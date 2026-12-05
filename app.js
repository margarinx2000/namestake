// NameStake — devnet web UI (vanilla JS + @solana/web3.js).
// Reads are plain RPC (no wallet needed). Writes go through a
// connected Phantom/Solflare wallet. Instructions are hand-encoded
// from the program's Anchor IDL, mirroring the on-chain design:
// fee only on the losers' pool, final claim takes the exact remainder,
// no-reveal expiry refunds stakes plus a pro-rata bond split.

const CFG = window.NAMESTAKE_CONFIG;
const { Connection, PublicKey, Transaction, TransactionInstruction, SystemProgram } =
  window.solanaWeb3;
const PROGRAM_ID = new PublicKey(CFG.programId);
const conn = new Connection(CFG.rpc, "confirmed");
const LAMPORTS = 1_000_000_000;

const DISC = {
  create_market: [103, 226, 97, 235, 200, 188, 251, 254],
  stake: [206, 176, 202, 18, 200, 209, 179, 108],
  reveal: [9, 35, 59, 190, 167, 249, 76, 115],
  claim: [62, 198, 214, 193, 213, 159, 108, 210],
  claim_refund: [15, 16, 30, 161, 255, 228, 97, 60],
  claim_host: [185, 238, 126, 28, 44, 247, 142, 209],
  expire: [243, 83, 205, 58, 57, 201, 247, 146],
};

// ---------- wallet ----------
let wallet = null; // { provider, publicKey }
function detectProvider() {
  if (window.phantom && window.phantom.solana) return window.phantom.solana;
  if (window.solana && window.solana.isPhantom) return window.solana;
  if (window.solflare) return window.solflare;
  return null;
}
async function connectWallet() {
  const provider = detectProvider();
  if (!provider) {
    alert(
      "No Solana wallet found. Install Phantom or Solflare, switch it to Devnet, " +
      "and reload. You can still browse all markets read-only without a wallet.",
    );
    return;
  }
  const resp = await provider.connect();
  wallet = { provider, publicKey: resp.publicKey };
  renderWalletBox();
  route();
}
function renderWalletBox() {
  const btn = document.getElementById("connect-btn");
  if (wallet) {
    const s = wallet.publicKey.toBase58();
    btn.textContent = s.slice(0, 4) + "…" + s.slice(-4);
  } else {
    btn.textContent = "Connect wallet";
  }
}
document.getElementById("connect-btn").addEventListener("click", connectWallet);
document.getElementById("program-link").textContent = CFG.programId;
document.getElementById("program-link").href =
  `https://explorer.solana.com/address/${CFG.programId}?cluster=devnet`;

// ---------- encoding helpers ----------
function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
const encU8 = (v) => new Uint8Array([v]);
const encU16 = (v) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); return b; };
const encU64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return b; };
const encI64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(v), true); return b; };
const encString = (s) => {
  const bytes = new TextEncoder().encode(s);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, bytes.length, true);
  return concatBytes([len, bytes]);
};
const encVecString = (arr) => {
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, arr.length, true);
  return concatBytes([len, ...arr.map(encString)]);
};
async function commitmentOf(options) {
  const bytes = concatBytes(options.map(encString));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}
function makeIx(name, keys, dataParts) {
  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: Buffer.from(concatBytes([new Uint8Array(DISC[name]), ...dataParts])),
  });
}
const marketPda = (host, id) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("market"), host.toBuffer(), Buffer.from(encU64(id))],
    PROGRAM_ID,
  )[0];
const positionPda = (market, staker) =>
  PublicKey.findProgramAddressSync(
    [Buffer.from("position"), market.toBuffer(), staker.toBuffer()],
    PROGRAM_ID,
  )[0];

async function sendTx(ixs) {
  if (!wallet) throw new Error("Connect a wallet first.");
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction();
  tx.recentBlockhash = blockhash;
  tx.feePayer = wallet.publicKey;
  for (const i of ixs) tx.add(i);
  const signed = await wallet.provider.signTransaction(tx);
  const sig = await conn.sendRawTransaction(signed.serialize());
  await conn.confirmTransaction(sig, "confirmed");
  return sig;
}

// ---------- decoding ----------
class Reader {
  constructor(buf) { this.buf = buf; this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); this.off = 8; }
  u8() { const v = this.dv.getUint8(this.off); this.off += 1; return v; }
  bool() { return this.u8() !== 0; }
  u16() { const v = this.dv.getUint16(this.off, true); this.off += 2; return v; }
  u64() { const v = this.dv.getBigUint64(this.off, true); this.off += 8; return v; }
  i64() { const v = this.dv.getBigInt64(this.off, true); this.off += 8; return v; }
  pubkey() { const v = new PublicKey(this.buf.slice(this.off, this.off + 32)); this.off += 32; return v; }
  string() {
    const n = this.dv.getUint32(this.off, true); this.off += 4;
    const v = new TextDecoder().decode(this.buf.slice(this.off, this.off + n)); this.off += n;
    return v;
  }
}
function decodeMarket(data) {
  const r = new Reader(data);
  const host = r.pubkey();
  const market_id = r.u64();
  r.off += 32; // commitment
  const n = r.dv.getUint32(r.off, true); r.off += 4;
  const options = [];
  for (let i = 0; i < n; i++) options.push(r.string());
  const fee_bps = r.u16();
  const reveal_deadline = r.i64();
  const bond = r.u64();
  const total_pool = r.u64();
  const option_totals = [];
  for (let i = 0; i < 8; i++) option_totals.push(r.u64());
  const status = r.u8();
  const winning_option = r.u8();
  const fee_amount = r.u64();
  r.u64(); r.u64(); r.u64(); r.u64(); // settlement progress fields
  const host_settled = r.bool();
  return {
    host, market_id, options, fee_bps, reveal_deadline, bond, total_pool,
    option_totals, status, winning_option, fee_amount, host_settled,
  };
}
function decodePosition(data) {
  const r = new Reader(data);
  const market = r.pubkey();
  const staker = r.pubkey();
  const amounts = [];
  for (let i = 0; i < 8; i++) amounts.push(r.u64());
  const total = r.u64();
  const claimed = r.bool();
  const refunded = r.bool();
  return { market, staker, amounts, total, claimed, refunded };
}
async function fetchMarket(addr) {
  const info = await conn.getAccountInfo(new PublicKey(addr), "confirmed");
  if (!info) return null;
  return { address: addr, ...decodeMarket(info.data) };
}
async function fetchPosition(marketAddr, stakerPk) {
  const pda = positionPda(new PublicKey(marketAddr), stakerPk);
  const info = await conn.getAccountInfo(pda, "confirmed");
  if (!info) return null;
  return decodePosition(info.data);
}

// ---------- known markets ----------
function knownMarkets() {
  const local = JSON.parse(localStorage.getItem("namestake.markets") || "[]");
  const map = new Map();
  for (const m of [...CFG.seededMarkets, ...local]) map.set(m.address, m);
  return [...map.values()];
}
function rememberMarket(address, title) {
  const local = JSON.parse(localStorage.getItem("namestake.markets") || "[]");
  if (!local.some((m) => m.address === address)) {
    local.push({ address, title: title || "" });
    localStorage.setItem("namestake.markets", JSON.stringify(local));
  }
}
const titleOf = (addr) => {
  const m = knownMarkets().find((k) => k.address === addr);
  return (m && m.title) || "A naming decision";
};

// ---------- formatting ----------
const fmtSol = (lamports) => (Number(lamports) / LAMPORTS).toFixed(4).replace(/0+$/, "").replace(/\.$/, ".0");
const statusName = (m, now) =>
  m.status === 1 ? "revealed" : m.status === 2 || now > Number(m.reveal_deadline) ? "expired" : "open";
function relTime(deadline) {
  const diff = Number(deadline) - Math.floor(Date.now() / 1000);
  const abs = Math.abs(diff);
  const d = Math.floor(abs / 86400), h = Math.floor((abs % 86400) / 3600), min = Math.floor((abs % 3600) / 60);
  const s = d > 0 ? `${d}d ${h}h` : h > 0 ? `${h}h ${min}m` : `${min}m`;
  return diff >= 0 ? `reveals within ${s}` : `deadline passed ${s} ago`;
}
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const explorerTx = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const explorerAddr = (a) => `https://explorer.solana.com/address/${a}?cluster=devnet`;

// ---------- views ----------
const view = document.getElementById("view");

async function viewList() {
  view.innerHTML = `<p class="loading">Loading markets from devnet…</p>`;
  const now = Math.floor(Date.now() / 1000);
  const cards = [];
  for (const k of knownMarkets()) {
    const m = await fetchMarket(k.address);
    if (!m) continue;
    const st = statusName(m, now);
    const pool = fmtSol(m.total_pool);
    const lis = m.options.map((o, i) => {
      const share = Number(m.total_pool) > 0
        ? Math.round((Number(m.option_totals[i]) / Number(m.total_pool)) * 100) : 0;
      return `<li><span>${esc(o)}</span><span class="share">${share}%</span></li>`;
    }).join("");
    cards.push(`
      <a class="card" href="#/market/${m.address}">
        <h3>${esc(k.title || "A naming decision")}</h3>
        <div class="meta">
          <span class="status ${st}">${st}</span>
          · pool ${pool} SOL · ${relTime(m.reveal_deadline)}
        </div>
        <ul class="names-preview">${lis}</ul>
      </a>`);
  }
  view.innerHTML = `
    <div class="grid">${cards.join("") || "<p>No markets found yet.</p>"}</div>
    <div class="load-box">
      <input id="load-addr" type="text" placeholder="Load any NameStake market by address">
      <button class="secondary" id="load-btn">Load</button>
    </div>`;
  document.getElementById("load-btn").addEventListener("click", () => {
    const a = document.getElementById("load-addr").value.trim();
    if (a) { rememberMarket(a, ""); location.hash = `#/market/${a}`; }
  });
}

async function viewMarket(addr) {
  view.innerHTML = `<p class="loading">Loading market…</p>`;
  const m = await fetchMarket(addr);
  if (!m) { view.innerHTML = `<p>Market not found on devnet.</p>`; return; }
  const now = Math.floor(Date.now() / 1000);
  const st = statusName(m, now);
  const myKey = wallet ? wallet.publicKey : null;
  const isHost = myKey && myKey.equals(m.host);
  const pos = myKey ? await fetchPosition(addr, myKey) : null;
  const winnerHasBackers = Number(m.option_totals[m.winning_option]) > 0;

  const optionsHtml = m.options.map((o, i) => {
    const tot = m.option_totals[i];
    const share = Number(m.total_pool) > 0 ? (Number(tot) / Number(m.total_pool)) * 100 : 0;
    const isWinner = m.status === 1 && m.winning_option === i;
    const canStake = wallet && st === "open" && !isHost;
    return `
    <div class="option-card ${isWinner ? "winner" : ""}">
      <div class="row">
        <span class="name">${esc(o)} ${isWinner ? "— the pick" : ""}</span>
        <span class="share">${share.toFixed(1)}% of pool · ${fmtSol(tot)} SOL staked</span>
      </div>
      <div class="bar"><div style="width:${share.toFixed(1)}%"></div></div>
      ${st === "open" ? `
      <div class="stake-form">
        <input type="number" id="amt-${i}" min="0.01" step="0.01" placeholder="0.10" ${canStake ? "" : "disabled"}>
        <span>SOL</span>
        <button data-stake="${i}" ${canStake ? "" : "disabled"}>Stake</button>
        ${isHost ? '<span class="share">Hosts cannot stake in their own market.</span>' : ""}
        ${!wallet ? '<span class="share">Connect a wallet to stake.</span>' : ""}
      </div>` : ""}
    </div>`;
  }).join("");

  let actionPanel = "";
  if (m.status === 1) {
    let claimBtn = "";
    if (pos && !pos.claimed) {
      if (!winnerHasBackers) {
        claimBtn = `<p>Nobody backed the winning name, so every staker claims a full refund.</p>
          <button id="claim-btn">Claim full refund (${fmtSol(pos.total)} SOL)</button>`;
      } else if (Number(pos.amounts[m.winning_option]) > 0) {
        claimBtn = `<p>You backed the winning name.</p><button id="claim-btn">Claim winnings</button>`;
      } else {
        claimBtn = `<p>Your stakes were on other names. Nothing to claim.</p>`;
      }
    }
    let hostBtn = "";
    if (isHost && !m.host_settled) {
      hostBtn = `<p>You are the host.</p><button id="host-claim-btn">Collect fee + bond</button>`;
    }
    actionPanel = `<div class="panel good"><strong>Revealed:</strong> the host picked
      “${esc(m.options[m.winning_option])}”. Host fee was ${fmtSol(m.fee_amount)} SOL
      (charged on the losers' pool only). ${claimBtn} ${hostBtn}
      <div class="msg" id="action-msg"></div></div>`;
  } else if (st === "expired") {
    let refundBtn = "";
    if (pos && !pos.refunded) {
      refundBtn = `<p>The host never revealed. Claim your stakes back plus your share of the forfeited bond.</p>
        <button id="refund-btn">Claim refund</button>`;
    }
    actionPanel = `<div class="panel"><strong>Expired:</strong> no reveal before the deadline.
      ${refundBtn}<div class="msg" id="action-msg"></div></div>`;
  } else if (isHost) {
    const opts = m.options.map((o, i) => `<option value="${i}">${esc(o)}</option>`).join("");
    actionPanel = `<div class="panel"><strong>Host reveal.</strong>
      Pick the name you are going with. This settles the market immediately.
      <div class="stake-form" style="margin-top:0.6rem">
        <select id="reveal-select">${opts}</select>
        <button id="reveal-btn">Reveal the pick</button>
      </div><div class="msg" id="action-msg"></div></div>`;
  }

  const myStakes = pos
    ? `<p class="meta">Your position: ${m.options.map((o, i) => Number(pos.amounts[i]) > 0 ? `${esc(o)} ${fmtSol(pos.amounts[i])} SOL` : null).filter(Boolean).join(" · ") || "none"}</p>`
    : "";

  view.innerHTML = `
    <div class="detail-head">
      <h2>${esc(titleOf(addr))}</h2>
      <div class="meta">
        <span class="status ${st}">${st}</span>
        · pool ${fmtSol(m.total_pool)} SOL · host fee ${(m.fee_bps / 100).toFixed(2)}% of the losers' pool
        · bond ${fmtSol(m.bond)} SOL · ${relTime(m.reveal_deadline)}
        (${new Date(Number(m.reveal_deadline) * 1000).toLocaleString()})
      </div>
      <div class="meta">Host <a class="mono" target="_blank" rel="noopener" href="${explorerAddr(m.host.toBase58())}">${m.host.toBase58()}</a></div>
      <div class="meta">Market <a class="mono" target="_blank" rel="noopener" href="${explorerAddr(addr)}">${addr}</a></div>
      ${myStakes}
    </div>
    ${optionsHtml}
    ${actionPanel}
    <div class="msg" id="stake-msg"></div>`;

  view.querySelectorAll("[data-stake]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const i = Number(btn.getAttribute("data-stake"));
      const amtSol = parseFloat(document.getElementById(`amt-${i}`).value);
      const msg = document.getElementById("stake-msg");
      if (!amtSol || amtSol <= 0) { msg.textContent = "Enter a stake amount in SOL."; msg.className = "msg err"; return; }
      try {
        msg.textContent = "Sending stake…"; msg.className = "msg";
        const market = new PublicKey(addr);
        const ix = makeIx("stake", [
          { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
          { pubkey: market, isSigner: false, isWritable: true },
          { pubkey: positionPda(market, wallet.publicKey), isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ], [encU8(i), encU64(Math.floor(amtSol * LAMPORTS))]);
        const sig = await sendTx([ix]);
        msg.innerHTML = `Staked. <a target="_blank" rel="noopener" href="${explorerTx(sig)}">View transaction</a>`;
        msg.className = "msg ok";
        setTimeout(() => viewMarket(addr), 1200);
      } catch (e) {
        msg.textContent = "Stake failed: " + (e.message || e);
        msg.className = "msg err";
      }
    });
  });

  const wire = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener("click", fn);
  };
  const actMsg = () => document.getElementById("action-msg");
  wire("claim-btn", async () => {
    try {
      actMsg().textContent = "Sending claim…";
      const market = new PublicKey(addr);
      const ix = makeIx("claim", [
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
        { pubkey: positionPda(market, wallet.publicKey), isSigner: false, isWritable: true },
      ], []);
      const sig = await sendTx([ix]);
      actMsg().innerHTML = `Claimed. <a target="_blank" rel="noopener" href="${explorerTx(sig)}">View transaction</a>`;
      setTimeout(() => viewMarket(addr), 1200);
    } catch (e) { actMsg().textContent = "Claim failed: " + (e.message || e); actMsg().className = "msg err"; }
  });
  wire("refund-btn", async () => {
    try {
      actMsg().textContent = "Sending refund claim…";
      const market = new PublicKey(addr);
      const ix = makeIx("claim_refund", [
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
        { pubkey: positionPda(market, wallet.publicKey), isSigner: false, isWritable: true },
      ], []);
      const sig = await sendTx([ix]);
      actMsg().innerHTML = `Refunded. <a target="_blank" rel="noopener" href="${explorerTx(sig)}">View transaction</a>`;
      setTimeout(() => viewMarket(addr), 1200);
    } catch (e) { actMsg().textContent = "Refund failed: " + (e.message || e); actMsg().className = "msg err"; }
  });
  wire("host-claim-btn", async () => {
    try {
      actMsg().textContent = "Sending host settlement…";
      const ix = makeIx("claim_host", [
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: new PublicKey(addr), isSigner: false, isWritable: true },
      ], []);
      const sig = await sendTx([ix]);
      actMsg().innerHTML = `Settled. <a target="_blank" rel="noopener" href="${explorerTx(sig)}">View transaction</a>`;
      setTimeout(() => viewMarket(addr), 1200);
    } catch (e) { actMsg().textContent = "Settlement failed: " + (e.message || e); actMsg().className = "msg err"; }
  });
  wire("reveal-btn", async () => {
    try {
      actMsg().textContent = "Sending reveal…";
      const winner = Number(document.getElementById("reveal-select").value);
      const ix = makeIx("reveal", [
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: new PublicKey(addr), isSigner: false, isWritable: true },
      ], [encVecString(m.options), encU8(winner)]);
      const sig = await sendTx([ix]);
      actMsg().innerHTML = `Revealed. <a target="_blank" rel="noopener" href="${explorerTx(sig)}">View transaction</a>`;
      setTimeout(() => viewMarket(addr), 1200);
    } catch (e) { actMsg().textContent = "Reveal failed: " + (e.message || e); actMsg().className = "msg err"; }
  });
}

function viewCreate() {
  const in2days = new Date(Date.now() + 2 * 86400 * 1000);
  const local = new Date(in2days.getTime() - in2days.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  view.innerHTML = `
    <h2>Host a naming market</h2>
    <p class="fineprint">You post the shortlist and a SOL bond. The shortlist is
    hash-committed on-chain, so it cannot be changed later. You cannot stake in
    your own market. If you do not reveal by the deadline, your bond is split
    among the stakers and everyone is refunded.</p>
    <form class="create" id="create-form">
      <label>What is being named? (display title, kept in this browser only)</label>
      <input type="text" id="c-title" placeholder="e.g. A founder names her delivery app">
      <label>The shortlist (2 to 8 names, max 32 characters each)</label>
      <div class="option-inputs" id="c-options">
        <input type="text" class="c-opt" placeholder="Name 1">
        <input type="text" class="c-opt" placeholder="Name 2">
        <input type="text" class="c-opt" placeholder="Name 3">
      </div>
      <button type="button" class="secondary" id="c-add">Add a name</button>
      <label>Your fee, % of the losers' pool only (max 10%)</label>
      <input type="number" id="c-fee" value="5" min="0" max="10" step="0.5">
      <label>Bond (SOL) — returned when you reveal, forfeited if you don't</label>
      <input type="number" id="c-bond" value="0.25" min="0.01" step="0.05">
      <label>Reveal deadline</label>
      <input type="datetime-local" id="c-deadline" value="${local}">
      <div style="margin-top:1rem"><button type="submit" ${wallet ? "" : "disabled"}>Create market</button>
      ${wallet ? "" : '<span class="share">Connect a wallet first.</span>'}</div>
      <div class="msg" id="c-msg"></div>
    </form>`;
  document.getElementById("c-add").addEventListener("click", () => {
    const box = document.getElementById("c-options");
    if (box.children.length >= 8) return;
    const input = document.createElement("input");
    input.type = "text"; input.className = "c-opt";
    input.placeholder = `Name ${box.children.length + 1}`;
    box.appendChild(input);
  });
  document.getElementById("create-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const msg = document.getElementById("c-msg");
    try {
      const options = [...document.querySelectorAll(".c-opt")].map((i) => i.value.trim()).filter(Boolean);
      if (options.length < 2 || options.length > 8) throw new Error("Give 2 to 8 names.");
      if (options.some((o) => new TextEncoder().encode(o).length > 32)) throw new Error("Each name is capped at 32 bytes.");
      const feeBps = Math.round(parseFloat(document.getElementById("c-fee").value) * 100);
      if (!(feeBps >= 0 && feeBps <= 1000)) throw new Error("Fee must be between 0% and 10%.");
      const bond = Math.floor(parseFloat(document.getElementById("c-bond").value) * LAMPORTS);
      if (!(bond > 0)) throw new Error("Bond must be positive.");
      const deadline = Math.floor(new Date(document.getElementById("c-deadline").value).getTime() / 1000);
      if (!(deadline > Math.floor(Date.now() / 1000))) throw new Error("Deadline must be in the future.");
      const marketId = Math.floor(Math.random() * 1_000_000_000);
      const market = marketPda(wallet.publicKey, marketId);
      const commitment = await commitmentOf(options);
      msg.textContent = "Sending create transaction…";
      const ix = makeIx("create_market", [
        { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
        { pubkey: market, isSigner: false, isWritable: true },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ], [encU64(marketId), encVecString(options), commitment, encI64(deadline), encU16(feeBps), encU64(bond)]);
      const sig = await sendTx([ix]);
      rememberMarket(market.toBase58(), document.getElementById("c-title").value.trim());
      msg.innerHTML = `Market created. <a target="_blank" rel="noopener" href="${explorerTx(sig)}">View transaction</a>`;
      msg.className = "msg ok";
      setTimeout(() => { location.hash = `#/market/${market.toBase58()}`; }, 1200);
    } catch (e) {
      msg.textContent = "Create failed: " + (e.message || e);
      msg.className = "msg err";
    }
  });
}

async function viewMine() {
  if (!wallet) {
    view.innerHTML = `<h2>My stakes</h2><p>Connect a wallet to see your positions.</p>`;
    return;
  }
  view.innerHTML = `<p class="loading">Loading your positions…</p>`;
  const rows = [];
  for (const k of knownMarkets()) {
    const m = await fetchMarket(k.address);
    if (!m) continue;
    const pos = await fetchPosition(k.address, wallet.publicKey);
    if (!pos) continue;
    const now = Math.floor(Date.now() / 1000);
    const st = statusName(m, now);
    const parts = m.options.map((o, i) => Number(pos.amounts[i]) > 0 ? `${esc(o)}: ${fmtSol(pos.amounts[i])}` : null).filter(Boolean).join(", ");
    let state = st;
    if (pos.claimed) state += ", claimed";
    if (pos.refunded) state += ", refunded";
    rows.push(`<tr>
      <td><a href="#/market/${k.address}">${esc(k.title || "A naming decision")}</a></td>
      <td>${parts}</td><td>${fmtSol(pos.total)} SOL</td><td>${state}</td></tr>`);
  }
  view.innerHTML = `<h2>My stakes</h2>
    ${rows.length ? `<table class="stakes"><tr><th>Market</th><th>Your names</th><th>Total</th><th>State</th></tr>${rows.join("")}</table>`
      : "<p>No positions yet in the known markets. Stake on a name from the market list.</p>"}`;
}

// ---------- router ----------
function route() {
  const hash = location.hash || "#/";
  const parts = hash.replace(/^#\//, "").split("/");
  if (parts[0] === "market" && parts[1]) viewMarket(parts[1]);
  else if (parts[0] === "create") viewCreate();
  else if (parts[0] === "mine") viewMine();
  else viewList();
}
window.addEventListener("hashchange", route);
route();
