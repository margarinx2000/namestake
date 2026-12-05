// NameStake — LiteSVM integration tests.
//
// Drives the real compiled program (sbpf v1 build) through the design's
// test list: payout math, multi-option splits, host-cannot-stake,
// no-reveal refunds with bond split, commitment mismatch, double-claim,
// single-staker, all-on-winner, zero-backer winner, deadline boundary.
// Instructions are encoded by hand from the Anchor IDL. Payouts are
// asserted on the MARKET account balance (exact to the lamport — the
// market pays no tx fees), staker balances are range-checked to absorb
// the 1-signature tx fee.

import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const PROGRAM_ID = new PublicKey("9GViqagh1sy9hq6oUe6XMY8S6LJLFT9muH3gCdMEDAoY");
const IDL = JSON.parse(
  readFileSync(join(here, "../target/idl/namestake.json"), "utf8"),
);

const svm = new LiteSVM();
svm.addProgramFromFile(
  PROGRAM_ID,
  process.env.PROGRAM_SO ?? join(here, "../target/deploy-v1/namestake.so"),
);

// ---------------- helpers ----------------
const SOL = 1_000_000_000n;
let passed = 0;
let failed = 0;
function check(label, cond, extra = "") {
  if (cond) {
    passed++;
    console.log(`  ok ${passed + failed}. ${label}`);
  } else {
    failed++;
    console.log(`  FAIL ${passed + failed}. ${label} ${extra}`);
  }
}

function setTime(ts) {
  const slot = svm.getClock().slot;
  svm.warpToSlot(slot + 1n);
  svm.expireBlockhash();
  const clock = svm.getClock();
  clock.unixTimestamp = BigInt(ts);
  svm.setClock(clock);
}
const nowTs = () => Number(svm.getClock().unixTimestamp);

function commitmentOf(options) {
  const parts = [];
  for (const o of options) {
    const b = Buffer.from(o, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32LE(b.length);
    parts.push(len, b);
  }
  return createHash("sha256").update(Buffer.concat(parts)).digest();
}

function argBuf(args, values) {
  const parts = [];
  for (const a of args) {
    const v = values[a.name];
    const t = typeof a.type === "string" ? a.type : JSON.stringify(a.type);
    if (t === "u8") { const x = Buffer.alloc(1); x.writeUInt8(v); parts.push(x); }
    else if (t === "u16") { const x = Buffer.alloc(2); x.writeUInt16LE(v); parts.push(x); }
    else if (t === "u32") { const x = Buffer.alloc(4); x.writeUInt32LE(v); parts.push(x); }
    else if (t === "u64") { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(v)); parts.push(x); }
    else if (t === "i64") { const x = Buffer.alloc(8); x.writeBigInt64LE(BigInt(v)); parts.push(x); }
    else if (t === "bool") { parts.push(Buffer.from([v ? 1 : 0])); }
    else if (t === "pubkey") { parts.push(v.toBuffer()); }
    else if (t === "string") {
      const b = Buffer.from(v, "utf8");
      const len = Buffer.alloc(4); len.writeUInt32LE(b.length);
      parts.push(len, b);
    } else if (t === '{"vec":"string"}') {
      const n = Buffer.alloc(4); n.writeUInt32LE(v.length); parts.push(n);
      for (const s of v) {
        const b = Buffer.from(s, "utf8");
        const len = Buffer.alloc(4); len.writeUInt32LE(b.length);
        parts.push(len, b);
      }
    } else if (t === '{"array":["u8",32]}') {
      parts.push(Buffer.from(v));
    } else {
      throw new Error("unsupported arg type " + t + " for " + a.name);
    }
  }
  return Buffer.concat(parts);
}

function ix(name, accounts, values = {}) {
  const def = IDL.instructions.find((i) => i.name === name);
  if (!def) throw new Error("no ix " + name);
  const keys = def.accounts.map((a) => {
    const pubkey = accounts[a.name];
    if (!pubkey) throw new Error(`missing account ${a.name} for ${name}`);
    return { pubkey, isSigner: !!a.signer, isWritable: !!a.writable };
  });
  const data = Buffer.concat([Buffer.from(def.discriminator), argBuf(def.args, values)]);
  return new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
}

function send(instructions, signers) {
  // Rotate the blockhash so byte-identical repeat transactions (e.g. a
  // deliberate double-claim) are not swallowed as AlreadyProcessed.
  svm.expireBlockhash();
  const tx = new Transaction();
  tx.recentBlockhash = svm.latestBlockhash();
  tx.feePayer = signers[0].publicKey;
  for (const i of instructions) tx.add(i);
  tx.sign(...signers);
  return svm.sendTransaction(tx);
}

function customCode(res) {
  if (!(res instanceof FailedTransactionMetadata)) return null;
  try {
    const inner = res.err().err();
    if (inner && typeof inner.code === "function") return Number(inner.code());
  } catch { /* fall through */ }
  try {
    const s = String(res.err().err());
    const m = s.match(/code:\s*(\d+)/);
    if (m) return Number(m[1]);
  } catch { /* fall through */ }
  return null;
}

function expectOk(label, res) {
  const bad = res instanceof FailedTransactionMetadata;
  check(label, !bad, bad ? JSON.stringify(res.err()) : "");
  return !bad;
}
function expectErr(label, res, code) {
  const isFail = res instanceof FailedTransactionMetadata;
  const got = customCode(res);
  check(label, isFail && got === code, `expected custom ${code}, got ${isFail ? got : "success"}`);
}

const bal = (pk) => svm.getBalance(pk);
function wallet() {
  const kp = Keypair.generate();
  svm.airdrop(kp.publicKey, 100n * SOL);
  return kp;
}
const marketPda = (host, id) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("market"), host.toBuffer(), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(id)); return b; })()],
    PROGRAM_ID,
  )[0];
const positionPda = (market, staker) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), staker.toBuffer()],
    PROGRAM_ID,
  )[0];
const SYS = SystemProgram.programId;

// Error codes (6000 + enum index in lib.rs)
const E = {
  InvalidOptionCount: 6000, CommitmentMismatch: 6006, MarketNotOpen: 6007,
  StakingClosed: 6008, HostCannotStake: 6009, NotRevealed: 6013,
  RevealTooLate: 6014, NothingToClaim: 6015, AlreadyClaimed: 6016,
  AlreadyRefunded: 6017, MarketNotExpired: 6019, HostCannotClaim: 6021,
  FeeTooHigh: 6003, DeadlineNotInFuture: 6004,
};

function createIx(host, id, options, feeBps, bond, deadline, commitmentOverride) {
  const market = marketPda(host.publicKey, id);
  return {
    market,
    ix: ix("create_market", { host: host.publicKey, market, system_program: SYS }, {
      market_id: id,
      options,
      commitment: commitmentOverride ?? commitmentOf(options),
      reveal_deadline: deadline,
      fee_bps: feeBps,
      bond_lamports: bond,
    }),
  };
}
function stakeIx(staker, market, opt, amount) {
  return ix("stake", {
    staker: staker.publicKey, market,
    position: positionPda(market, staker.publicKey), system_program: SYS,
  }, { option_index: opt, amount });
}
function revealIx(host, market, options, winner) {
  return ix("reveal", { host: host.publicKey, market }, { options, winning_index: winner });
}
function claimIx(staker, market, name = "claim") {
  return ix(name, {
    staker: staker.publicKey, market,
    position: positionPda(market, staker.publicKey),
  });
}
const hostClaimIx = (host, market) => ix("claim_host", { host: host.publicKey, market });

// ---------------- run ----------------
const BASE = 1_700_000_000;
setTime(BASE);

console.log("Scenario 0: create-time validation");
{
  const host = wallet();
  const dl = BASE + 3600;
  let r = createIx(host, 900, ["Only"], 100, SOL, dl);
  expectErr("1 option rejected", send([r.ix], [host]), E.InvalidOptionCount);
  r = createIx(host, 901, ["A", "B"], 1001, SOL, dl);
  expectErr("fee 1001 bps rejected", send([r.ix], [host]), E.FeeTooHigh);
  r = createIx(host, 902, ["A", "B"], 100, SOL, BASE - 10);
  expectErr("past deadline rejected", send([r.ix], [host]), E.DeadlineNotInFuture);
  const bad = Buffer.alloc(32, 7);
  r = createIx(host, 903, ["A", "B"], 100, SOL, dl, bad);
  expectErr("wrong commitment at create rejected", send([r.ix], [host]), E.CommitmentMismatch);
}

console.log("Scenario 1: payout math, multi-option, host bar, mismatch, double-claim");
{
  const host = wallet(), alice = wallet(), bob = wallet(), carol = wallet();
  const opts = ["Alpha", "Beta", "Gamma"];
  const { market, ix: cix } = createIx(host, 1, opts, 500, SOL, BASE + 3600);
  expectOk("create market 1", send([cix], [host]));
  const rentMin = svm.minimumBalanceForRentExemption(
    BigInt(svm.getAccount(market).data.length),
  );
  check("market holds rent + bond after create", bal(market) === rentMin + SOL,
    `got ${bal(market)} want ${rentMin + SOL}`);

  expectErr("host cannot stake in own market",
    send([stakeIx(host, market, 0, SOL)], [host]), E.HostCannotStake);

  expectOk("alice stakes 2 on Alpha", send([stakeIx(alice, market, 0, 2n * SOL)], [alice]));
  expectOk("bob stakes 1 on Alpha", send([stakeIx(bob, market, 0, SOL)], [bob]));
  expectOk("bob also stakes 1 on Beta", send([stakeIx(bob, market, 1, SOL)], [bob]));
  expectOk("carol stakes 3 on Beta", send([stakeIx(carol, market, 1, 3n * SOL)], [carol]));
  expectOk("carol stakes 1 on Gamma", send([stakeIx(carol, market, 2, SOL)], [carol]));
  // pool = 8 SOL; totals [3, 4, 1]

  expectErr("reveal with altered shortlist rejected",
    send([revealIx(host, market, ["Alpha", "Beta", "Delta"], 0)], [host]),
    E.CommitmentMismatch);
  expectOk("host reveals Alpha as winner",
    send([revealIx(host, market, opts, 0)], [host]));

  expectErr("pure loser (carol) has nothing to claim",
    send([claimIx(carol, market)], [carol]), E.NothingToClaim);

  // losers pool 5 SOL, fee 5% = 0.25, net winnings 4.75.
  // alice: stake 2 of winners' 3 -> floor(2*4.75/3) = 3_166_666_666 + 2 back.
  let before = bal(market);
  expectOk("alice claims", send([claimIx(alice, market)], [alice]));
  check("alice payout exact 5_166_666_666",
    before - bal(market) === 5_166_666_666n, `delta ${before - bal(market)}`);

  expectErr("alice double-claim rejected",
    send([claimIx(alice, market)], [alice]), E.AlreadyClaimed);

  // bob is the final winner claimer: remainder 4_750_000_000-3_166_666_666
  // = 1_583_333_334 winnings + 1 stake back.
  before = bal(market);
  expectOk("bob claims (final winner)", send([claimIx(bob, market)], [bob]));
  check("bob payout exact 2_583_333_334 (remainder scheme)",
    before - bal(market) === 2_583_333_334n, `delta ${before - bal(market)}`);

  before = bal(market);
  expectOk("host claims fee + bond", send([hostClaimIx(host, market)], [host]));
  check("host payout exact 1_250_000_000 (0.25 fee + 1 bond)",
    before - bal(market) === 1_250_000_000n, `delta ${before - bal(market)}`);
  check("market drained to exactly its rent reserve", bal(market) === rentMin,
    `got ${bal(market)} want ${rentMin}`);
}

console.log("Scenario 2: no-reveal refund path with bond split");
{
  const host = wallet(), alice = wallet(), bob = wallet(), carol = wallet();
  const opts = ["One", "Two"];
  const { market, ix: cix } = createIx(host, 2, opts, 250, SOL, BASE + 600);
  expectOk("create market 2", send([cix], [host]));
  const rentMin = svm.minimumBalanceForRentExemption(
    BigInt(svm.getAccount(market).data.length),
  );
  expectOk("alice stakes 1 on One", send([stakeIx(alice, market, 0, SOL)], [alice]));
  expectOk("bob stakes 3 on Two", send([stakeIx(bob, market, 1, 3n * SOL)], [bob]));

  expectErr("refund before deadline rejected",
    send([claimIx(alice, market, "claim_refund")], [alice]), E.MarketNotExpired);
  expectErr("host cannot claim while open",
    send([hostClaimIx(host, market)], [host]), E.HostCannotClaim);

  setTime(BASE + 601);
  expectOk("anyone can expire the market",
    send([ix("expire", { market })], [carol]));
  expectErr("host cannot reclaim bond after expiry with stakes",
    send([hostClaimIx(host, market)], [host]), E.HostCannotClaim);

  // bond 1 SOL split pro-rata over pool 4: alice 0.25, bob remainder 0.75.
  let before = bal(market);
  expectOk("alice refunds", send([claimIx(alice, market, "claim_refund")], [alice]));
  check("alice refund exact 1_250_000_000 (1 stake + 0.25 bond)",
    before - bal(market) === 1_250_000_000n, `delta ${before - bal(market)}`);
  expectErr("alice double refund rejected",
    send([claimIx(alice, market, "claim_refund")], [alice]), E.AlreadyRefunded);

  before = bal(market);
  expectOk("bob refunds (final)", send([claimIx(bob, market, "claim_refund")], [bob]));
  check("bob refund exact 3_750_000_000 (3 stake + 0.75 bond remainder)",
    before - bal(market) === 3_750_000_000n, `delta ${before - bal(market)}`);
  check("market drained to exactly its rent reserve", bal(market) === rentMin);
  setTime(BASE); // restore for later scenarios
}

console.log("Scenario 3a: single staker backs the winner");
{
  const host = wallet(), dave = wallet();
  const { market, ix: cix } = createIx(host, 3, ["Solo", "Other"], 500, SOL / 2n, BASE + 3600);
  expectOk("create market 3", send([cix], [host]));
  expectOk("dave stakes 2 on Solo", send([stakeIx(dave, market, 0, 2n * SOL)], [dave]));
  expectOk("reveal Solo", send([revealIx(host, market, ["Solo", "Other"], 0)], [host]));
  const before = bal(market);
  expectOk("dave claims", send([claimIx(dave, market)], [dave]));
  check("single staker gets exactly his 2 SOL back (no losers, no fee)",
    before - bal(market) === 2n * SOL, `delta ${before - bal(market)}`);
  const b2 = bal(market);
  expectOk("host claims (fee 0 + bond)", send([hostClaimIx(host, market)], [host]));
  check("host payout is exactly the 0.5 SOL bond", b2 - bal(market) === SOL / 2n);
}

console.log("Scenario 3b: all stakes on the winning option");
{
  const host = wallet(), alice = wallet(), bob = wallet();
  const { market, ix: cix } = createIx(host, 4, ["Yes", "No"], 500, SOL / 2n, BASE + 3600);
  expectOk("create market 4", send([cix], [host]));
  expectOk("alice stakes 1 on Yes", send([stakeIx(alice, market, 0, SOL)], [alice]));
  expectOk("bob stakes 2 on Yes", send([stakeIx(bob, market, 0, 2n * SOL)], [bob]));
  expectOk("reveal Yes", send([revealIx(host, market, ["Yes", "No"], 0)], [host]));
  let before = bal(market);
  expectOk("alice claims", send([claimIx(alice, market)], [alice]));
  check("alice gets exactly 1 SOL back (fee only touches losers' pool)",
    before - bal(market) === SOL, `delta ${before - bal(market)}`);
  before = bal(market);
  expectOk("bob claims", send([claimIx(bob, market)], [bob]));
  check("bob gets exactly 2 SOL back", before - bal(market) === 2n * SOL);
  before = bal(market);
  expectOk("host claims", send([hostClaimIx(host, market)], [host]));
  check("host payout is bond only, fee is zero", before - bal(market) === SOL / 2n);
}

console.log("Scenario 4: revealed winner has zero backers -> full refunds via claim");
{
  const host = wallet(), alice = wallet(), bob = wallet();
  const opts = ["A", "B", "C"];
  const { market, ix: cix } = createIx(host, 5, opts, 500, SOL, BASE + 3600);
  expectOk("create market 5", send([cix], [host]));
  const rentMin = svm.minimumBalanceForRentExemption(
    BigInt(svm.getAccount(market).data.length),
  );
  expectOk("alice stakes 1.5 on A", send([stakeIx(alice, market, 0, 1_500_000_000n)], [alice]));
  expectOk("bob stakes 2.5 on B", send([stakeIx(bob, market, 1, 2_500_000_000n)], [bob]));
  expectOk("host reveals C (zero backers)",
    send([revealIx(host, market, opts, 2)], [host]));
  let before = bal(market);
  expectOk("alice claims full refund", send([claimIx(alice, market)], [alice]));
  check("alice refunded exactly 1.5 SOL", before - bal(market) === 1_500_000_000n);
  before = bal(market);
  expectOk("bob claims full refund", send([claimIx(bob, market)], [bob]));
  check("bob refunded exactly 2.5 SOL", before - bal(market) === 2_500_000_000n);
  before = bal(market);
  expectOk("host claims bond (fee zero)", send([hostClaimIx(host, market)], [host]));
  check("host payout is exactly the 1 SOL bond", before - bal(market) === SOL);
  check("market drained to exactly its rent reserve", bal(market) === rentMin);
}

console.log("Scenario 5: deadline boundary semantics");
{
  const host = wallet(), alice = wallet();
  const T = BASE + 5000;
  const { market, ix: cix } = createIx(host, 6, ["Now", "Later"], 100, SOL, T);
  expectOk("create market 6", send([cix], [host]));
  setTime(T - 1);
  expectOk("stake one second before deadline works",
    send([stakeIx(alice, market, 0, SOL)], [alice]));
  setTime(T);
  expectErr("stake exactly at deadline is closed",
    send([stakeIx(alice, market, 1, SOL)], [alice]), E.StakingClosed);
  expectOk("reveal exactly at deadline still works",
    send([revealIx(host, market, ["Now", "Later"], 0)], [host]));

  const host2 = wallet(), bob = wallet();
  const { market: m7, ix: c7 } = createIx(host2, 7, ["X", "Y"], 100, SOL, T + 10);
  expectOk("create market 7", send([c7], [host2]));
  expectOk("bob stakes 2 on X", send([stakeIx(bob, m7, 0, 2n * SOL)], [bob]));
  setTime(T + 11);
  expectErr("reveal after deadline rejected",
    send([revealIx(host2, m7, ["X", "Y"], 0)], [host2]), E.RevealTooLate);
  const before = bal(m7);
  expectOk("bob refunds via claim_refund (auto-expire)",
    send([claimIx(bob, m7, "claim_refund")], [bob]));
  check("sole staker refund = 2 stake + whole 1 SOL bond",
    before - bal(m7) === 3n * SOL, `delta ${before - bal(m7)}`);
}

console.log(`\nTOTAL: ${passed} passed, ${failed} failed, ${passed + failed} checks`);
process.exit(failed === 0 ? 0 : 1);
