# nft-owner-rescue

`nft-owner-rescue` is a small **Node.js** toolkit for a common worst-case scenario:

- An NFT project’s **deployer/owner wallet is compromised**
- The contract is `Ownable` (or similar) and still controlled by the hacked key
- You need to **transfer ownership to a safe wallet** *without* broadcasting a public mempool transaction that a bot can frontrun, copy, or race

It uses **Flashbots-style private bundles** so a **funding** transaction and one or more **signed actions** from the compromised wallet can land in the **same block**, atomically from the chain’s point of view for that bundle.

There is **no web UI** in this repo: you configure `.env` and run **`npm run …`** scripts.

---

## How the ownership rescue works (high level)

1. Your **safe wallet** sends just enough **ETH** to the **compromised wallet** to pay gas for the rescue transaction(s).
2. In the *same bundle*, the **compromised wallet** calls the target contract (for example **`transferOwnership(NEW_OWNER)`** on an `Ownable` contract).
3. The bundle is **simulated**, then **submitted** to one or more **relay URLs**. The scripts retry across a **window of future block numbers** and, if not included, **loop forever** building fresh bundles (new fees, new nonces) until success or you stop the process.

---

## How private bundles help (and what they do not fix)

**Helpful when**

- ETH sent to the compromised wallet on-chain is **immediately swept** by malware or monitoring, so you **cannot** fund gas for a normal public transaction.
- You want the **funding** and **sensitive call** to execute together so a watcher cannot “snipe” funds in between.

**They do not**

- Remove malware from your machine or guarantee that **`HACKED_PK`** is not exfiltrated again.
- Guarantee **inclusion**: builders may ignore bundles; fees may be too low; network conditions change.
- Replace legal or professional incident response.

---

## Safety warnings (read this)

- **If the compromised key is live malware**, assume it is observed. Prefer a **clean machine**, minimal tooling, and keys that are **only** used for this recovery.
- **A wrong `NEW_OWNER` is irreversible** on standard `Ownable` flows — you can lock yourself out. Triple-check **checksum addresses** and test mental traces of every transaction.
- This repo assumes the target contract exposes **`transferOwnership(address)`** and optionally **`owner()`** for a sanity check (`rescue.js`). Non-standard admin patterns may need code changes.
- **`SAFE_PK` pays** relay tips and sends funding ETH. Ensure it holds enough **ETH** (see per-script funding notes below).
- **`AUTH_PK`** is only for relay authentication in Flashbots’ client pattern. It must **not** be a valuable key, but treat it like a secret once used.

---

## Prerequisites

- **Node.js 18+** (recommended)
- An **Alchemy** (or compatible) **Ethereum mainnet** API key — scripts build  
  `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}` internally (**chain ID 1** only).
- A **safe wallet** with enough **ETH** for funding + tips (amounts depend on gas market and script; NFT sweep prints a **required ≈** balance check).
- Optional: a dedicated **`AUTH_PK`** for a **stable** Flashbots auth signer instead of a random key each run.

---

## Install

```bash
npm install
```

Use **`npm ci`** in CI or when you want a clean install strictly from `package-lock.json`.

---

## What’s in this repo (each file, what it does, how to use it)

| Path | Purpose | How you use it |
| --- | --- | --- |
| `package.json` | Declares dependencies (`ethers` v5, `@flashbots/ethers-provider-bundle`, `dotenv`) and npm scripts: `rescue`, `sweep`, `sweep:nfts`. | After `npm install`, run those scripts; see [npm scripts](#npm-scripts). |
| `package-lock.json` | Locks dependency versions for reproducible installs. | Commit in the public repo; run `npm install` or `npm ci`. |
| `rescue.js` | **Ownership rescue**: bundle = safe → hacked **ETH transfer**, then hacked → `CONTRACT_ADDRESS` **`transferOwnership(NEW_OWNER)`**. Uses **`owner()`** pre-check when available. | `npm run rescue` with `CONTRACT_ADDRESS`, `NEW_OWNER`, and shared keys. **Fee / retry knobs are constants in the file**, not env vars. |
| `sweep-tokens.js` | **ERC-20 sweep**: for each token in `TOKENS`, **`transfer(sweepTo, full balance)`** from the hacked wallet. **Dedupes** token addresses. Skips tokens with **zero** balance and exits. | `npm run sweep` with `TOKENS` set; optional `SWEEP_TO`, gas/tip env vars. |
| `sweep-nfts.js` | **ERC-721 / ERC-1155 sweep** for **explicit** items only. Filters by **`ownerOf`** / **`balanceOf`**. Can **batch** ERC-1155 per contract (`safeBatchTransferFrom`). Runs **`estimateGas`** and overwrites limits with **115% + 3000** margin. **Preflight `eth_call`** per NFT tx before simulation. Checks **safe wallet ETH** before submitting. | `npm run sweep:nfts` with `ERC721_ITEMS` and/or `ERC1155_ITEMS`. |
| `.env.example` | **Committed template** for all variables (no real secrets). | `cp .env.example .env` and edit. |
| `.env` | **Your secrets** (private keys, API key). | **Never commit.** `.gitignore` ignores `.env` and `.env.*` except `!.env.example`. |
| `.gitignore` | Ignores `node_modules/`, env files, keys, logs, build output, IDE/OS cruft, `scripts/experimental/`, `private/`. | Protects you on `git add` / push. |
| `LICENSE` | **MIT** license. | See file for terms. |
| `README.md` | This documentation. | — |
| `node_modules/` | Installed packages (**created by npm**; large). | **Do not commit.** Remove before publishing if you accidentally tracked it. Regenerate with `npm install`. |

### npm scripts

| Command | Runs |
| --- | --- |
| `npm run rescue` | `node rescue.js` |
| `npm run sweep` | `node sweep-tokens.js` |
| `npm run sweep:nfts` | `node sweep-nfts.js` |

### Local-only / not published

- **`scripts/experimental/`** — scratch or old copies on your machine; **gitignored**. Not supported entrypoints for clones of the public repo.

---

## Bundle mechanics (technical detail)

All three scripts share the same **overall pattern**:

1. **Chain**: Ethereum mainnet, **`CHAIN_ID = 1`**.
2. **Transactions**: **EIP-1559** (`type: 2`) with `maxFeePerGas` and `maxPriorityFeePerGas` (**tip** from `SWEEP_TIP_GWEI` where applicable, or hardcoded in `rescue.js`).
3. **Relay list**: `RELAYS` env is **comma-separated** URLs; default `https://relay.flashbots.net`.
4. **Auth signer**: `AUTH_PK` wallet if set, else **`ethers.Wallet.createRandom()`** (new identity each run).
5. **Block targeting**: `startBlock = currentBlock + 1` (`TARGET_BLOCKS_AHEAD = 1`). The bundle is submitted for blocks **`startBlock` … `startBlock + SUBMIT_FOR_N_BLOCKS - 1`** (per script defaults differ).
6. **Bundle order**: **First** tx is always signed by **`SAFE_PK`** (funds the hacked wallet). **Following** txs are signed by **`HACKED_PK`** with sequential **nonces** starting at the pending nonce.
7. **Per attempt**: a new **`replacementUuid`** (UUID v4) is generated for Flashbots bundle replacement semantics.
8. **Simulation**: the signed bundle is **simulated** on relays until one reports success (no `firstRevert`). On failure, the process **exits with code 1** (except normal “nothing to do” exits).
9. **Inclusion wait**: for each target block, the script may **`wait()`** on the bundle result; **`BundleIncluded`** prints tx hashes from **`receipts()`** and exits **0**. **`AccountNonceTooHigh`** exits **0** with a warning (nonce drift / tx already landed).
10. **Retry loop**: if the window passes without inclusion, the script **sleeps** briefly and **repeats** with fresh block numbers and fees (infinite loop until success or you interrupt).

**`rescue.js`-specific pricing**: `maxFeePerGas` uses **`getMaxBaseFeeInFutureBlock`** for the **furthest** block in the submission window, then adds the tip — so later blocks in the window are not underpriced if base fee rises.

**`sweep-nfts.js`-specific pricing**: if **`USE_MAX_BASE_FEE=false`** (default), base fee is **`getBaseFeeInNextBlock`** from the **current head**’s `gasUsed` / `gasLimit`. If **`true`**, it uses **`getMaxBaseFeeInFutureBlock`** for the furthest target block (more headroom, often **higher** `maxFeePerGas`).

---

## Recommended playbook

1. **Isolate** the incident (new machine or VM if possible).
2. **Create** `.env` from `.env.example`; use **fresh** keys only where you can (`AUTH_PK`).
3. **Run ownership rescue first** if the goal is to save the contract:  
   `npm run rescue`  
   Confirm on Etherscan that **`owner()`** is `NEW_OWNER`.
4. **Sweep ERC-20s** if needed: `npm run sweep`.
5. **Sweep NFTs** last or when ownership no longer matters for transfers: `npm run sweep:nfts`.

Order can vary with your threat model; the above minimizes “still owner on a contract” surprises.

---

## Step-by-step setup

1. **Clone / open the repo** and install:

   ```bash
   npm install
   ```

2. **Create `.env`** (never commit):

   ```bash
   cp .env.example .env
   ```

3. **Fill required variables** for the script you will run (see [Complete environment reference](#complete-environment-reference)).

4. **Optional**: set **`AUTH_PK`** to a dedicated throwaway key for stable relay auth.

5. **Optional**: set **`RELAYS`** to a comma-separated list if you use multiple builders/relays.

6. **Run** the appropriate **`npm run`** command and watch logs until **`INCLUDED`** or a clear exit message.

7. **Verify on Etherscan** (or your explorer) that state changed as expected.

---

## Complete environment reference

Variables **read from the environment** (via `dotenv` loading `.env`):

| Variable | Required by | Default if unset | Description |
| --- | --- | --- | --- |
| `ALCHEMY_KEY` | All scripts | — | Alchemy API key; used in RPC URL `https://eth-mainnet.g.alchemy.com/v2/...` |
| `SAFE_PK` | All scripts | — | Private key of wallet that **pays** bundle tips and sends **funding ETH** to the hacked address |
| `HACKED_PK` | All scripts | — | Private key of **compromised** wallet (signs rescue / sweeps) |
| `AUTH_PK` | All scripts (optional) | random wallet each run | Flashbots **auth** signer; not for holding funds |
| `RELAYS` | All scripts | `https://relay.flashbots.net` | Comma-separated relay base URLs |
| `CONTRACT_ADDRESS` | `rescue.js` | — | Target `Ownable` (or compatible) contract |
| `NEW_OWNER` | `rescue.js` | — | Address passed to **`transferOwnership`** |
| `TOKENS` | `sweep-tokens.js` | — | Comma-separated **ERC-20** contract addresses (checksum-normalized; duplicates removed) |
| `SWEEP_TO` | `sweep-tokens.js`, `sweep-nfts.js` | address from `SAFE_PK` | Recipient of swept **tokens / NFTs** |
| `SWEEP_TIP_GWEI` | `sweep-tokens.js`, `sweep-nfts.js` | **`120`** (tokens), **`2`** (NFTs) | `maxPriorityFeePerGas` in **gwei** |
| `TOKEN_TX_GAS_LIMIT` | `sweep-tokens.js` | `70000` | Static gas limit per ERC-20 `transfer` (not re-estimated in code) |
| `SUBMIT_FOR_N_BLOCKS` | `sweep-tokens.js`, `sweep-nfts.js` | **`12`** (tokens), **`1`** (NFTs) | Number of consecutive target blocks per attempt |
| `FUNDING_BUFFER_PCT` | `sweep-tokens.js`, `sweep-nfts.js` | **`20`** (tokens), **`5`** (NFTs) | Percent added on top of **estimated funding** need |
| `ERC721_ITEMS` | `sweep-nfts.js` | — | CSV: `contract:tokenId,...` |
| `ERC1155_ITEMS` | `sweep-nfts.js` | — | CSV: `contract:tokenId:amount,...` |
| `ERC721_METHOD` | `sweep-nfts.js` | `transferFrom` | `transferFrom` or `safeTransferFrom` (both use `from = hacked`, `to = sweepTo`) |
| `ERC721_TX_GAS_LIMIT` | `sweep-nfts.js` | `120000` | **Initial** limit before **`estimateGas`** overwrites |
| `ERC1155_TX_GAS_LIMIT` | `sweep-nfts.js` | `170000` | Per **`safeTransferFrom`** before estimate |
| `ERC1155_BATCH_TX_GAS_LIMIT` | `sweep-nfts.js` | `320000` | Per **`safeBatchTransferFrom`** before estimate |
| `ERC1155_USE_BATCH` | `sweep-nfts.js` | `true` | If `true`, group ERC-1155 by contract and batch |
| `USE_MAX_BASE_FEE` | `sweep-nfts.js` | `false` | `false` = next-block base fee estimate; `true` = max base fee over full block window |

**`rescue.js` does not read** `SWEEP_TIP_GWEI`, `SUBMIT_FOR_N_BLOCKS`, or `FUNDING_BUFFER_PCT` from env. Those are **hardcoded** (next section).

---

## `rescue.js` constants (edit the file to tune)

These are **not** environment variables in the current code:

| Constant | Value in source | Role |
| --- | --- | --- |
| `TIP_GWEI` | `"120"` | Priority fee (gwei); try **160** or **200** if never included |
| `FUND_TX_GAS` | `21000` | ETH transfer to hacked wallet |
| `OWNERSHIP_TX_GAS` | `100000` | Gas limit for `transferOwnership` |
| `FUNDING_BUFFER_PCT` | `20` | +20% on funding amount vs `maxFeePerGas * OWNERSHIP_TX_GAS` |
| `TARGET_BLOCKS_AHEAD` | `1` | First target block = head + 1 |
| `SUBMIT_FOR_N_BLOCKS` | `12` | Blocks per attempt |
| `SLEEP_MS` | `200` | Pause between block submissions |

**Pre-check**: if **`owner()`** returns `NEW_OWNER`, the script prints success and **exits 0**.

---

## Usage (commands)

### Ownership rescue

```bash
npm run rescue
```

Requires: `ALCHEMY_KEY`, `SAFE_PK`, `HACKED_PK`, `CONTRACT_ADDRESS`, `NEW_OWNER`.

### Sweep ERC-20 tokens

```bash
npm run sweep
```

Requires: `ALCHEMY_KEY`, `SAFE_PK`, `HACKED_PK`, `TOKENS`.  
If every listed token has **zero** balance on the hacked wallet, the script exits cleanly with a message.

### Sweep ERC-721 / ERC-1155 NFTs

**Item list format**

- **`ERC721_ITEMS`:** `contract:tokenId,contract:tokenId`  
  Example: `0xabc...:1,0xdef...:42`

- **`ERC1155_ITEMS`:** `contract:tokenId:amount,...`  
  Example: `0xabc...:1:5` → id **1**, amount **5**

At least one of `ERC721_ITEMS` or `ERC1155_ITEMS` must be non-empty.

**ERC-1155 batching**

- With **`ERC1155_USE_BATCH=true`**, items are grouped **per contract** into one **`safeBatchTransferFrom`** per group.
- With **`false`**, each item is a separate **`safeTransferFrom`**.

**Gas limits on NFT sweep**

- Env limits are starting points; each tx’s `gasLimit` is replaced by **`estimateGas`** from the hacked address, then **`floor(1.15 * estimate) + 3000`**.

```bash
npm run sweep:nfts
```

---

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `Simulation failed across relays` | Wrong nonce, contract **revert** (not owner, paused, wrong ABI), insufficient **funding** in simulation, or relay/API issues. NFT sweep: read **`Preflight failed`** lines for the exact call. |
| `BundleIncluded` never appears | Raise **`TIP_GWEI`** (`rescue.js`) or **`SWEEP_TIP_GWEI`**; for NFTs try **`USE_MAX_BASE_FEE=true`**; widen **`SUBMIT_FOR_N_BLOCKS`**; ensure **`SAFE`** has enough ETH. |
| `AccountNonceTooHigh` | A tx from that address already landed publicly or in another bundle; re-check explorer and nonces. |
| `SAFE wallet lacks ETH` (**NFT sweep only**) | Script compares balance to funding + safe’s own **21000** gas for the fund tx. Add ETH to **`SAFE_PK`**. |
| `Missing env: …` | Variable not set in `.env` or shell. |
| `Set ERC721_ITEMS and/or ERC1155_ITEMS` | NFT sweep needs at least one list. |
| Ownership rescue exits early “already NEW_OWNER” | **`owner()`** already matches; no action needed. |

---

## Limitations / notes

- **Mainnet only** in code (`CHAIN_ID = 1`); other networks need fork/edits.
- **Alchemy URL is hardcoded**; swapping to Infura etc. requires a small code change.
- **Defaults differ by script** for tip, buffer, and block window — set env explicitly if you want one policy everywhere.
- **ERC-20 sweep** does not re-estimate gas per token; exotic tokens may need a higher **`TOKEN_TX_GAS_LIMIT`**.
- **NFT sweep** uses **`safeTransferFrom` / `safeBatchTransferFrom`** for ERC-1155 only; ERC-721 can use **`transferFrom`** or **`safeTransferFrom`** via **`ERC721_METHOD`**.
- Local prototypes belong in **`scripts/experimental/`** (gitignored).

---

## Author

- X: `https://x.com/true_jdharmony`

If this helped you recover ownership or assets, a follow or share is appreciated.

---

## License

MIT (see `LICENSE`).
