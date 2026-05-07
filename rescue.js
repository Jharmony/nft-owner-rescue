require("dotenv").config();
const { randomUUID } = require("crypto");
const { ethers } = require("ethers");
const {
  FlashbotsBundleProvider,
  FlashbotsBundleResolution,
} = require("@flashbots/ethers-provider-bundle");

const CHAIN_ID = 1;

// Comma-separated relay URLs via env RELAYS. Defaults to Flashbots relay only.
const RELAYS = (process.env.RELAYS || "https://relay.flashbots.net")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean);

// Fee/gas knobs
const TIP_GWEI = "120"; // start here; if still not included after many attempts, try 160 or 200
const FUND_TX_GAS = 21000;
const OWNERSHIP_TX_GAS = 100000; // safe upper bound
const FUNDING_BUFFER_PCT = 20; // +20% buffer

// Inclusion strategy
const TARGET_BLOCKS_AHEAD = 1;
const SUBMIT_FOR_N_BLOCKS = 12; // <-- increased (was 5)
const SLEEP_MS = 200;

const OWNABLE_IFACE = new ethers.utils.Interface([
  "function transferOwnership(address newOwner)",
  "function owner() view returns (address)",
]);

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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

async function main() {
  const ALCHEMY_KEY = env("ALCHEMY_KEY");
  const SAFE_PK = env("SAFE_PK");
  const HACKED_PK = env("HACKED_PK");
  const CONTRACT_ADDRESS = ethers.utils.getAddress(env("CONTRACT_ADDRESS"));
  const NEW_OWNER = ethers.utils.getAddress(env("NEW_OWNER"));

  const provider = new ethers.providers.JsonRpcProvider(
    `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    { chainId: CHAIN_ID, name: "mainnet" }
  );

  const safeWallet = new ethers.Wallet(SAFE_PK, provider);
  const hackedWallet = new ethers.Wallet(HACKED_PK, provider);

  console.log("SAFE:", safeWallet.address);
  console.log("HACKED:", hackedWallet.address);
  console.log("CONTRACT:", CONTRACT_ADDRESS);
  console.log("NEW OWNER:", NEW_OWNER);

  // Stable auth signer helps some relays; if you don't set AUTH_PK, we randomize
  const authSigner = process.env.AUTH_PK
    ? new ethers.Wallet(process.env.AUTH_PK)
    : ethers.Wallet.createRandom();

  const relays = await initRelayProviders(provider, authSigner);
  console.log("RELAYS:", relays.map((r) => r.url).join(", "));
  console.log("");

  const tip = ethers.utils.parseUnits(TIP_GWEI, "gwei");
  const transferOwnershipData = OWNABLE_IFACE.encodeFunctionData(
    "transferOwnership",
    [NEW_OWNER]
  );

  let attempt = 0;

  while (true) {
    attempt++;

    const currentBlock = await provider.getBlockNumber();
    const startBlock = currentBlock + TARGET_BLOCKS_AHEAD;
    const headBlock = await provider.getBlock(currentBlock);
    const baseFee = headBlock.baseFeePerGas || ethers.BigNumber.from(0);

    // Price for the furthest block in this submission window.
    // If we only price for +1 and then reuse for many future blocks, later targets
    // can be silently underpriced as base fee moves up.
    const furthestBlockAhead = TARGET_BLOCKS_AHEAD + SUBMIT_FOR_N_BLOCKS - 1;
    const maxBaseFeeFuture = FlashbotsBundleProvider.getMaxBaseFeeInFutureBlock(
      baseFee,
      furthestBlockAhead
    );
    const maxFeePerGas = maxBaseFeeFuture.add(tip);

    const safeNonce = await provider.getTransactionCount(safeWallet.address, "pending");
    const hackedNonce = await provider.getTransactionCount(hackedWallet.address, "pending");
    // Flashbots expects replacementUuid to be a valid UUID string.
    const replacementUuid = randomUUID();

    // Fast pre-check: if already rescued, stop.
    try {
      const ownerData = await provider.call({
        to: CONTRACT_ADDRESS,
        data: OWNABLE_IFACE.encodeFunctionData("owner", []),
      });
      const [ownerAddr] = OWNABLE_IFACE.decodeFunctionResult("owner", ownerData);
      if (ownerAddr.toLowerCase() === NEW_OWNER.toLowerCase()) {
        console.log("✅ Contract owner is already NEW_OWNER. Exiting.");
        process.exit(0);
      }
    } catch {
      // Non-ownable contracts may not expose owner(); ignore.
    }

    // Funding needed so hacked wallet can pay for OWNERSHIP_TX_GAS at maxFeePerGas
    const hackedGasCost = maxFeePerGas.mul(OWNERSHIP_TX_GAS);
    const fundingAmountWei = hackedGasCost
      .mul(100 + FUNDING_BUFFER_PCT)
      .div(100);

    console.log(
      `[attempt ${attempt}] startBlock=${startBlock} window=${SUBMIT_FOR_N_BLOCKS} maxFeePerGas=${ethers.utils.formatUnits(
        maxFeePerGas,
        "gwei"
      )} gwei tip=${TIP_GWEI} gwei fund=${ethers.utils.formatEther(fundingAmountWei)} ETH`
    );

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

    const ownershipTx = {
      chainId: CHAIN_ID,
      type: 2,
      to: CONTRACT_ADDRESS,
      data: transferOwnershipData,
      value: 0,
      gasLimit: OWNERSHIP_TX_GAS,
      maxFeePerGas,
      maxPriorityFeePerGas: tip,
      nonce: hackedNonce,
    };

    const bundle = [
      { signer: safeWallet, transaction: fundTx },
      { signer: hackedWallet, transaction: ownershipTx },
    ];

    // Sign bundle per relay (some relays are picky; this is safest)
    const signedByRelay = await Promise.all(
      relays.map(async ({ url, fb }) => {
        const signed = await fb.signBundle(bundle);
        return { url, fb, signed };
      })
    );

    // Simulate on the first relay that responds
    let simOk = false;
    for (const r of signedByRelay) {
      try {
        const sim = await r.fb.simulate(r.signed, startBlock);
        if (sim?.error) continue;
        if (sim?.firstRevert) continue;
        simOk = true;
        break;
      } catch {
        // ignore and try next relay
      }
    }

    if (!simOk) {
      console.error("Simulation failed across relays. (Not a revert log; relay-side failure)");
      process.exit(1);
    }

    console.log(`[attempt ${attempt}] Simulation OK. Submitting to relays...`);

    // Submit same bundle for a window of blocks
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

      // Log relay submissions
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

      // Wait result using the first successful relay response (if any)
      const primary = sends.find(
        (x) => x.status === "fulfilled" && x.value?.res && !x.value?.res?.error
      )?.value;

      if (primary?.res) {
        const resolution = await primary.res.wait();
        const name = FlashbotsBundleResolution[resolution] || resolution;
        console.log(`  block ${b} resolution: ${name}`);

        try {
          const stats = await relays[0].fb.getBundleStatsV2(primary.res.bundleHash, b);
          if (!stats?.error) {
            const considered = stats.consideredByBuildersAt?.length || 0;
            const sealed = stats.sealedByBuildersAt?.length || 0;
            console.log(`  stats consideredByBuilders=${considered} sealedByBuilders=${sealed}`);
          }
        } catch {
          // ignore stats failures
        }

        if (resolution === FlashbotsBundleResolution.BundleIncluded) {
          console.log("\n✅ INCLUDED — ownership should be transferred.");
          const receipts = await primary.res.receipts();
          if (receipts?.length) {
            console.log("Tx hashes:", receipts.map((r) => r.transactionHash).join(", "));
          }
          process.exit(0);
        }

        if (resolution === FlashbotsBundleResolution.AccountNonceTooHigh) {
          console.log(
            "\n⚠️ Nonce too high — nonce changed / already used. Check contract owner on Etherscan."
          );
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
