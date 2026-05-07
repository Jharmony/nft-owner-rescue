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
const SUBMIT_FOR_N_BLOCKS = Number(process.env.SUBMIT_FOR_N_BLOCKS || "12");
const SLEEP_MS = 200;

const TIP_GWEI = process.env.SWEEP_TIP_GWEI || "120";
const FUND_TX_GAS = 21000;
const TOKEN_TX_GAS_LIMIT = Number(process.env.TOKEN_TX_GAS_LIMIT || "70000");
const FUNDING_BUFFER_PCT = Number(process.env.FUNDING_BUFFER_PCT || "20");

const ERC20_IFACE = new ethers.utils.Interface([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function symbol() view returns (string)",
]);

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseAddresses(csv) {
  const out = csv
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => ethers.utils.getAddress(x));
  return [...new Set(out)];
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

async function tokenInfo(provider, token, owner) {
  const tokenContract = new ethers.Contract(token, ERC20_IFACE, provider);
  const [balance, symbol] = await Promise.all([
    tokenContract.balanceOf(owner),
    tokenContract.symbol().catch(() => "UNKNOWN"),
  ]);
  return { token, balance, symbol };
}

async function main() {
  const ALCHEMY_KEY = env("ALCHEMY_KEY");
  const SAFE_PK = env("SAFE_PK");
  const HACKED_PK = env("HACKED_PK");
  const TOKENS = parseAddresses(env("TOKENS"));

  const provider = new ethers.providers.JsonRpcProvider(
    `https://eth-mainnet.g.alchemy.com/v2/${ALCHEMY_KEY}`,
    { chainId: CHAIN_ID, name: "mainnet" }
  );

  const safeWallet = new ethers.Wallet(SAFE_PK, provider);
  const hackedWallet = new ethers.Wallet(HACKED_PK, provider);
  const sweepTo = process.env.SWEEP_TO
    ? ethers.utils.getAddress(process.env.SWEEP_TO)
    : safeWallet.address;

  console.log("SAFE:", safeWallet.address);
  console.log("HACKED:", hackedWallet.address);
  console.log("SWEEP_TO:", sweepTo);
  console.log("TOKENS:", TOKENS.join(", "));

  const authSigner = process.env.AUTH_PK
    ? new ethers.Wallet(process.env.AUTH_PK)
    : ethers.Wallet.createRandom();

  const relays = await initRelayProviders(provider, authSigner);
  console.log("RELAYS:", relays.map((r) => r.url).join(", "));
  console.log("");

  const tip = ethers.utils.parseUnits(TIP_GWEI, "gwei");

  let attempt = 0;
  while (true) {
    attempt++;

    const tokenStates = await Promise.all(
      TOKENS.map((t) => tokenInfo(provider, t, hackedWallet.address))
    );
    const sweepSet = tokenStates.filter((t) => t.balance.gt(0));

    if (!sweepSet.length) {
      console.log("No non-zero token balances found in compromised wallet. Exiting.");
      process.exit(0);
    }

    console.log(
      `[attempt ${attempt}] tokens with balance: ${sweepSet
        .map((t) => `${t.symbol}(${t.token})`)
        .join(", ")}`
    );

    const currentBlock = await provider.getBlockNumber();
    const startBlock = currentBlock + TARGET_BLOCKS_AHEAD;
    const headBlock = await provider.getBlock(currentBlock);
    const baseFee = headBlock.baseFeePerGas || ethers.BigNumber.from(0);

    const furthestBlockAhead = TARGET_BLOCKS_AHEAD + SUBMIT_FOR_N_BLOCKS - 1;
    const maxBaseFeeFuture = FlashbotsBundleProvider.getMaxBaseFeeInFutureBlock(
      baseFee,
      furthestBlockAhead
    );
    const maxFeePerGas = maxBaseFeeFuture.add(tip);
    const safeNonce = await provider.getTransactionCount(safeWallet.address, "pending");
    const hackedNonce = await provider.getTransactionCount(hackedWallet.address, "pending");
    const replacementUuid = randomUUID();

    const tokenGasBudget = ethers.BigNumber.from(TOKEN_TX_GAS_LIMIT).mul(sweepSet.length);
    const fundingAmountWei = maxFeePerGas
      .mul(tokenGasBudget)
      .mul(100 + FUNDING_BUFFER_PCT)
      .div(100);

    console.log(
      `[attempt ${attempt}] startBlock=${startBlock} window=${SUBMIT_FOR_N_BLOCKS} maxFeePerGas=${ethers.utils.formatUnits(
        maxFeePerGas,
        "gwei"
      )} gwei tip=${TIP_GWEI} gwei txCount=${sweepSet.length} fund=${ethers.utils.formatEther(
        fundingAmountWei
      )} ETH`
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

    const tokenTxs = sweepSet.map((t, idx) => ({
      chainId: CHAIN_ID,
      type: 2,
      to: t.token,
      data: ERC20_IFACE.encodeFunctionData("transfer", [sweepTo, t.balance]),
      value: 0,
      gasLimit: TOKEN_TX_GAS_LIMIT,
      maxFeePerGas,
      maxPriorityFeePerGas: tip,
      nonce: hackedNonce + idx,
    }));

    const bundle = [
      { signer: safeWallet, transaction: fundTx },
      ...tokenTxs.map((tx) => ({ signer: hackedWallet, transaction: tx })),
    ];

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
        if (sim?.error) continue;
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
          console.log("\n✅ INCLUDED — token sweep submitted.");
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
