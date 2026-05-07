require("dotenv").config();
const { randomUUID } = require("crypto");
const { ethers } = require("ethers");
const {
  FlashbotsBundleProvider,
  FlashbotsBundleResolution,
} = require("@flashbots/ethers-provider-bundle");

const CHAIN_ID = 1;
const RELAYS = (process.env.RELAYS || "https://relay.flashbots.net")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);

const TARGET_BLOCKS_AHEAD = 1;
const SUBMIT_FOR_N_BLOCKS = Number(process.env.SUBMIT_FOR_N_BLOCKS || "1");
const SLEEP_MS = 200;

const TIP_GWEI = process.env.SWEEP_TIP_GWEI || "2";
const FUND_TX_GAS = 21000;
const ERC721_TX_GAS_LIMIT = Number(process.env.ERC721_TX_GAS_LIMIT || "120000");
const ERC1155_TX_GAS_LIMIT = Number(process.env.ERC1155_TX_GAS_LIMIT || "170000");
const ERC1155_BATCH_TX_GAS_LIMIT = Number(process.env.ERC1155_BATCH_TX_GAS_LIMIT || "320000");
const ERC1155_USE_BATCH = (process.env.ERC1155_USE_BATCH || "true").toLowerCase() === "true";
const ERC721_METHOD = (process.env.ERC721_METHOD || "transferFrom").trim();
const FUNDING_BUFFER_PCT = Number(process.env.FUNDING_BUFFER_PCT || "5");
const USE_MAX_BASE_FEE = (process.env.USE_MAX_BASE_FEE || "false").toLowerCase() === "true";

const ERC721_IFACE = new ethers.utils.Interface([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
]);

const ERC1155_IFACE = new ethers.utils.Interface([
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)",
  "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)",
]);

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseBn(value) {
  return ethers.BigNumber.from(value.trim());
}

function errMsg(e) {
  return (
    e?.error?.message ||
    e?.reason ||
    e?.message ||
    String(e)
  );
}

function parseERC721Items(csv) {
  if (!csv || !csv.trim()) return [];
  return csv
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((item) => {
      const parts = item.split(":");
      if (parts.length !== 2) {
        throw new Error(`Bad ERC721 item "${item}". Expected contract:tokenId`);
      }
      return {
        contract: ethers.utils.getAddress(parts[0].trim()),
        tokenId: parseBn(parts[1]),
      };
    });
}

function parseERC1155Items(csv) {
  if (!csv || !csv.trim()) return [];
  return csv
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((item) => {
      const parts = item.split(":");
      if (parts.length !== 3) {
        throw new Error(`Bad ERC1155 item "${item}". Expected contract:tokenId:amount`);
      }
      return {
        contract: ethers.utils.getAddress(parts[0].trim()),
        tokenId: parseBn(parts[1]),
        amount: parseBn(parts[2]),
      };
    });
}

async function initRelayProviders(provider, authSigner) {
  const out = [];
  for (const url of RELAYS) {
    try {
      const fb = await FlashbotsBundleProvider.create(provider, authSigner, url);
      out.push({ url, fb });
    } catch (e) {
      console.error(`[relay init] Failed for ${url}: ${e?.message || e}`);
    }
  }
  if (!out.length) throw new Error("No relay providers available.");
  return out;
}

async function filterOwned721(provider, hacked, items) {
  const checks = await Promise.all(
    items.map(async (i) => {
      try {
        const c = new ethers.Contract(i.contract, ERC721_IFACE, provider);
        const owner = await c.ownerOf(i.tokenId);
        return owner.toLowerCase() === hacked.toLowerCase() ? i : null;
      } catch {
        return null;
      }
    })
  );
  return checks.filter(Boolean);
}

async function filterOwned1155(provider, hacked, items) {
  const checks = await Promise.all(
    items.map(async (i) => {
      try {
        const c = new ethers.Contract(i.contract, ERC1155_IFACE, provider);
        const bal = await c.balanceOf(hacked, i.tokenId);
        return bal.gte(i.amount) && i.amount.gt(0) ? i : null;
      } catch {
        return null;
      }
    })
  );
  return checks.filter(Boolean);
}

function withGasMargin(estimated) {
  // Keep funding tight to reduce leftover ETH in compromised wallet.
  // +15% plus a small fixed cushion for estimator variance.
  return estimated.mul(115).div(100).add(3000);
}

function build1155Transfers(owned1155, hackedAddress, sweepTo, maxFeePerGas, tip, startNonce) {
  const txs = [];
  let nonce = startNonce;

  if (ERC1155_USE_BATCH) {
    const grouped = new Map();
    for (const item of owned1155) {
      const key = item.contract.toLowerCase();
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(item);
    }
    for (const [, group] of grouped) {
      const ids = group.map((g) => g.tokenId);
      const amounts = group.map((g) => g.amount);
      txs.push({
        chainId: CHAIN_ID,
        type: 2,
        to: group[0].contract,
        data: ERC1155_IFACE.encodeFunctionData("safeBatchTransferFrom", [
          hackedAddress,
          sweepTo,
          ids,
          amounts,
          "0x",
        ]),
        value: 0,
        gasLimit: ERC1155_BATCH_TX_GAS_LIMIT,
        maxFeePerGas,
        maxPriorityFeePerGas: tip,
        nonce: nonce++,
      });
    }
    return txs;
  }

  for (const item of owned1155) {
    txs.push({
      chainId: CHAIN_ID,
      type: 2,
      to: item.contract,
      data: ERC1155_IFACE.encodeFunctionData("safeTransferFrom", [
        hackedAddress,
        sweepTo,
        item.tokenId,
        item.amount,
        "0x",
      ]),
      value: 0,
      gasLimit: ERC1155_TX_GAS_LIMIT,
      maxFeePerGas,
      maxPriorityFeePerGas: tip,
      nonce: nonce++,
    });
  }
  return txs;
}

async function main() {
  const ALCHEMY_KEY = env("ALCHEMY_KEY");
  const SAFE_PK = env("SAFE_PK");
  const HACKED_PK = env("HACKED_PK");

  const requested721 = parseERC721Items(process.env.ERC721_ITEMS || "");
  const requested1155 = parseERC1155Items(process.env.ERC1155_ITEMS || "");
  if (!requested721.length && !requested1155.length) {
    throw new Error("Set ERC721_ITEMS and/or ERC1155_ITEMS in .env");
  }

  const provider = new ethers.providers.JsonRpcProvider(
    `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    { chainId: CHAIN_ID, name: "mainnet" }
  );

  const safeWallet = new ethers.Wallet(SAFE_PK, provider);
  const hackedWallet = new ethers.Wallet(HACKED_PK, provider);
  const sweepTo = process.env.SWEEP_TO
    ? ethers.utils.getAddress(process.env.SWEEP_TO)
    : safeWallet.address;

  const authSigner = process.env.AUTH_PK
    ? new ethers.Wallet(process.env.AUTH_PK)
    : ethers.Wallet.createRandom();

  const relays = await initRelayProviders(provider, authSigner);
  const tip = ethers.utils.parseUnits(TIP_GWEI, "gwei");
  if (!["transferFrom", "safeTransferFrom"].includes(ERC721_METHOD)) {
    throw new Error(`Bad ERC721_METHOD="${ERC721_METHOD}". Use transferFrom or safeTransferFrom`);
  }

  console.log("SAFE:", safeWallet.address);
  console.log("HACKED:", hackedWallet.address);
  console.log("SWEEP_TO:", sweepTo);
  console.log(`REQUESTED: ERC721=${requested721.length} ERC1155=${requested1155.length}`);
  console.log(`ERC721_METHOD: ${ERC721_METHOD}`);
  console.log("RELAYS:", relays.map((r) => r.url).join(", "));
  console.log("");

  let attempt = 0;
  while (true) {
    attempt++;

    const [owned721, owned1155] = await Promise.all([
      filterOwned721(provider, hackedWallet.address, requested721),
      filterOwned1155(provider, hackedWallet.address, requested1155),
    ]);

    if (!owned721.length && !owned1155.length) {
      console.log("No requested NFTs currently owned by compromised wallet. Exiting.");
      process.exit(0);
    }

    const currentBlock = await provider.getBlockNumber();
    const startBlock = currentBlock + TARGET_BLOCKS_AHEAD;
    const headBlock = await provider.getBlock(currentBlock);
    const baseFee = headBlock.baseFeePerGas || ethers.BigNumber.from(0);
    let feeBaseForTarget;
    if (USE_MAX_BASE_FEE) {
      const furthestBlockAhead = TARGET_BLOCKS_AHEAD + SUBMIT_FOR_N_BLOCKS - 1;
      feeBaseForTarget = FlashbotsBundleProvider.getMaxBaseFeeInFutureBlock(
        baseFee,
        furthestBlockAhead
      );
    } else {
      feeBaseForTarget = FlashbotsBundleProvider.getBaseFeeInNextBlock(
        baseFee,
        headBlock.gasUsed,
        headBlock.gasLimit
      );
    }
    const maxFeePerGas = feeBaseForTarget.add(tip);

    const safeNonce = await provider.getTransactionCount(safeWallet.address, "pending");
    const hackedNonce = await provider.getTransactionCount(hackedWallet.address, "pending");
    const replacementUuid = randomUUID();

    const erc721Txs = owned721.map((item, idx) => ({
      chainId: CHAIN_ID,
      type: 2,
      to: item.contract,
      data: ERC721_IFACE.encodeFunctionData(ERC721_METHOD, [
        hackedWallet.address,
        sweepTo,
        item.tokenId,
      ]),
      value: 0,
      gasLimit: ERC721_TX_GAS_LIMIT,
      maxFeePerGas,
      maxPriorityFeePerGas: tip,
      nonce: hackedNonce + idx,
    }));

    const erc1155Txs = build1155Transfers(
      owned1155,
      hackedWallet.address,
      sweepTo,
      maxFeePerGas,
      tip,
      hackedNonce + erc721Txs.length
    );

    const nftTxs = [...erc721Txs, ...erc1155Txs];

    // Low-cost mode: estimate per-transfer gas and overwrite static gas limits.
    for (const tx of nftTxs) {
      try {
        const estimated = await provider.estimateGas({
          from: hackedWallet.address,
          to: tx.to,
          data: tx.data,
          value: 0,
        });
        tx.gasLimit = withGasMargin(estimated);
      } catch (e) {
        console.error(`Gas estimation failed for tx to ${tx.to}: ${errMsg(e)}`);
        process.exit(1);
      }
    }

    const totalGasBudget = nftTxs.reduce(
      (acc, tx) => acc.add(ethers.BigNumber.from(tx.gasLimit)),
      ethers.BigNumber.from(0)
    );
    const fundingAmountWei = maxFeePerGas
      .mul(totalGasBudget)
      .mul(100 + FUNDING_BUFFER_PCT)
      .div(100);
    const safeBalance = await provider.getBalance(safeWallet.address);
    const safeRequired = fundingAmountWei.add(maxFeePerGas.mul(FUND_TX_GAS));

    console.log(
      `[attempt ${attempt}] owned721=${owned721.length} owned1155=${owned1155.length} txCount=${nftTxs.length}`
    );
    console.log(
      `[attempt ${attempt}] startBlock=${startBlock} window=${SUBMIT_FOR_N_BLOCKS} maxFeePerGas=${ethers.utils.formatUnits(
        maxFeePerGas,
        "gwei"
      )} gwei fund=${ethers.utils.formatEther(fundingAmountWei)} ETH useMaxBaseFee=${USE_MAX_BASE_FEE}`
    );
    console.log(
      `[attempt ${attempt}] SAFE balance=${ethers.utils.formatEther(
        safeBalance
      )} ETH required≈${ethers.utils.formatEther(safeRequired)} ETH`
    );

    if (safeBalance.lt(safeRequired)) {
      console.error(
        `SAFE wallet lacks ETH for funding tx + gas. Need ~${ethers.utils.formatEther(
          safeRequired
        )} ETH, have ${ethers.utils.formatEther(safeBalance)} ETH.`
      );
      process.exit(1);
    }

    const fundTx = {
      chainId: CHAIN_ID,
      type: 2,
      to: hackedWallet.address,
      value: fundingAmountWei,
      gasLimit: FUND_TX_GAS,
      maxFeePerGas,
      maxPriorityFeePerGas: tip,
      nonce: safeNonce,
    };

    const bundle = [
      { signer: safeWallet, transaction: fundTx },
      ...nftTxs.map((tx) => ({ signer: hackedWallet, transaction: tx })),
    ];

    // Preflight individual NFT calls from compromised wallet context
    // to surface clearer errors before bundle simulation.
    let preflightOk = true;
    for (const tx of nftTxs) {
      try {
        await provider.call({
          from: hackedWallet.address,
          to: tx.to,
          data: tx.data,
          value: 0,
        });
      } catch (e) {
        preflightOk = false;
        console.error(`Preflight failed for tx to ${tx.to}: ${errMsg(e)}`);
      }
    }
    if (!preflightOk) {
      console.error("Preflight checks failed. Exiting.");
      process.exit(1);
    }

    const signedByRelay = await Promise.all(
      relays.map(async ({ url, fb }) => {
        const signed = await fb.signBundle(bundle);
        return { url, fb, signed };
      })
    );

    let simOk = false;
    for (const r of signedByRelay) {
      try {
        const sim = await r.fb.simulate(r.signed, startBlock);
        if (sim?.error) {
          console.error(`Simulation error at relay ${r.url}: ${sim.error.message}`);
          continue;
        }
        if (sim?.firstRevert) {
          console.error(
            `Simulation revert at relay ${r.url}: ${sim.firstRevert.error || "unknown"}`
          );
          continue;
        }
        simOk = true;
        break;
      } catch {
        // try next relay
      }
    }

    if (!simOk) {
      console.error("Simulation failed across relays. Exiting.");
      process.exit(1);
    }

    console.log(`[attempt ${attempt}] Simulation OK. Submitting to relays...`);

    for (let b = startBlock; b < startBlock + SUBMIT_FOR_N_BLOCKS; b++) {
      const sends = await Promise.allSettled(
        signedByRelay.map(async ({ url, fb, signed }) => {
          try {
            const res = await fb.sendRawBundle(signed, b, { replacementUuid });
            return { url, res };
          } catch (e) {
            return { url, error: e };
          }
        })
      );

      for (const s of sends) {
        if (s.status !== "fulfilled") {
          console.log(`  submit -> rejected: ${s.reason?.message || s.reason}`);
          continue;
        }
        const { url, res, error } = s.value;
        if (error) {
          console.log(`  submit ${url} -> error: ${error.message || error}`);
        } else if (res?.error) {
          console.log(`  submit ${url} -> error: ${res.error.message}`);
        } else {
          console.log(`  submit ${url} -> ok (block ${b})`);
        }
      }

      const primary = sends.find(
        (x) => x.status === "fulfilled" && x.value?.res && !x.value?.res?.error
      )?.value;

      if (primary?.res) {
        const resolution = await primary.res.wait();
        const name = FlashbotsBundleResolution[resolution] || resolution;
        console.log(`  block ${b} resolution: ${name}`);

        if (resolution === FlashbotsBundleResolution.BundleIncluded) {
          console.log("\n✅ INCLUDED — NFT sweep submitted.");
          const receipts = await primary.res.receipts();
          if (receipts?.length) {
            console.log("Tx hashes:", receipts.map((r) => r.transactionHash).join(", "));
          }
          process.exit(0);
        }

        if (resolution === FlashbotsBundleResolution.AccountNonceTooHigh) {
          console.log("\n⚠️ Nonce too high — nonce changed or tx already landed. Exiting.");
          process.exit(0);
        }
      }

      await sleep(SLEEP_MS);
    }

    console.log(`[attempt ${attempt}] Not included in window. Retrying...\n`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
