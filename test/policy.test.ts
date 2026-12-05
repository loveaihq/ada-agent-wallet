import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, decideDeposit, decideParty, decideOverhead, mcpResource, parsePolicy, remaining, withoutFragment, LOVELACE_CAPS_DETAIL, type SpendRecord } from "../src/policy.ts";

const USDM = "e675b46e4d2242c991a8932a99db3044e80515ae14b4c4ccf6b3f4c9.0014df10745553444d"; // USDM preprod
const PAYEE = "addr1q9payee";
const policy = parsePolicy({
  agents: {
    scanner: {
      perTxMax: { lovelace: "5000000", [USDM]: "2000000" },
      dailyMax: { lovelace: "12000000" },
      allowedPayees: [PAYEE],
      maxPerHour: 3,
      approvalAbove: { lovelace: "3000000" },
    },
    open: { perTxMax: { lovelace: "1000000" }, allowedPayees: ["*"] },
    escrow: {
      perTxMax: { lovelace: "5000000" },
      allowedPayees: ["*"],
      allowedAssetTransferMethods: ["default", "masumi"],
    },
  },
});
const T0 = 1_700_000_000_000;
const req = (over: Partial<Parameters<typeof decide>[2]> = {}) => ({
  agentId: "scanner", payTo: PAYEE, asset: "lovelace", amount: 1_000_000n, reason: "pay for data api", now: T0, ...over,
});

test("allow within all limits", () => assert.equal(decide(policy, [], req()).verdict, "allow"));
test("unknown agent denied", () => assert.equal(decide(policy, [], req({ agentId: "nope" })).rule, "unknown_agent"));
test("reason required", () => {
  assert.equal(decide(policy, [], req({ reason: "" })).rule, "reason");
  assert.equal(decide(policy, [], req({ reason: "  " })).rule, "reason");
  // A number or an object is what an untyped caller sends; `.trim` on it was a crash, not a denial.
  assert.equal(decide(policy, [], req({ reason: 42 as unknown as string })).rule, "reason");
  assert.equal(decide(policy, [], req({ reason: undefined as unknown as string })).rule, "reason");
});
test("asset not listed denied", () => assert.equal(decide(policy, [], req({ asset: "0".repeat(56) + ".00" })).rule, "asset"));
test("payee allowlist", () => {
  assert.equal(decide(policy, [], req({ payTo: "addr1other" })).rule, "payee");
  assert.equal(decide(policy, [], req({ agentId: "open", payTo: "addr1other" })).verdict, "allow");
});
test("per-tx max", () => assert.equal(decide(policy, [], req({ amount: 5_000_001n })).rule, "per_tx_max"));
test("daily max rolls over 24h", () => {
  const ledger: SpendRecord[] = [
    { ts: T0 - 2 * 3600e3, agentId: "scanner", asset: "lovelace", amount: 5_000_000n },
    { ts: T0 - 5 * 3600e3, agentId: "scanner", asset: "lovelace", amount: 5_000_000n },
  ];
  assert.equal(decide(policy, ledger, req({ amount: 2_000_001n })).rule, "daily_max");
  assert.equal(decide(policy, ledger, req({ amount: 2_000_000n })).verdict, "allow");
  const old = ledger.map(r => ({ ...r, ts: T0 - 25 * 3600e3 }));
  assert.equal(decide(policy, old, req({ amount: 2_000_001n })).verdict, "allow");
});
test("daily max defaults to perTxMax when unset", () => {
  const ledger: SpendRecord[] = [{ ts: T0 - 60e3, agentId: "scanner", asset: USDM, amount: 1_500_000n }];
  assert.equal(decide(policy, ledger, req({ asset: USDM, amount: 600_000n })).rule, "daily_max");
});
test("hourly rate limit", () => {
  const ledger: SpendRecord[] = [1, 2, 3].map(i => ({ ts: T0 - i * 60e3, agentId: "scanner", asset: "lovelace", amount: 1n }));
  assert.equal(decide(policy, ledger, req()).rule, "rate");
  const stale = ledger.map(r => ({ ...r, ts: T0 - 61 * 60e3 }));
  assert.equal(decide(policy, stale, req()).verdict, "allow");
});
test("approval threshold", () => {
  assert.equal(decide(policy, [], req({ amount: 3_000_001n })).verdict, "needs_approval");
  assert.equal(decide(policy, [], req({ amount: 3_000_000n })).verdict, "allow");
});
test("other agents' spend does not count", () => {
  const ledger: SpendRecord[] = [{ ts: T0, agentId: "open", asset: "lovelace", amount: 12_000_000n }];
  assert.equal(decide(policy, ledger, req()).verdict, "allow");
});
test("remaining budget", () => {
  const ledger: SpendRecord[] = [{ ts: T0 - 1000, agentId: "scanner", asset: "lovelace", amount: 4_000_000n }];
  const r = remaining(policy, ledger, "scanner", T0)!;
  assert.equal(r.assets.lovelace.dailyRemaining, "8000000");
  assert.equal(r.assets.lovelace.dailySpent, "4000000");
  assert.equal(r.assets.lovelace.dailyMax, "12000000");
  assert.equal(r.assets.lovelace.overBudget, false);
  assert.equal(r.paymentsLastHour, 1);
});
test("remaining budget does not hide an overspend behind a clamped zero", () => {
  const ledger: SpendRecord[] = [{ ts: T0 - 1000, agentId: "scanner", asset: "lovelace", amount: 15_000_000n }];
  const r = remaining(policy, ledger, "scanner", T0)!;
  assert.equal(r.assets.lovelace.dailyRemaining, "0"); // a negative budget is not spendable
  assert.equal(r.assets.lovelace.dailySpent, "15000000"); // but the breach is still legible
  assert.equal(r.assets.lovelace.overBudget, true);
});
test("masumi is denied unless the agent opts in", () => {
  // The escrow locks buyer collateral on top of `amount`, which no field in the policy can see.
  assert.equal(decide(policy, [], req({ assetTransferMethod: "masumi" })).rule, "asset_transfer_method");
  assert.equal(decide(policy, [], req({ assetTransferMethod: "script" })).rule, "asset_transfer_method");
  assert.equal(decide(policy, [], req({ assetTransferMethod: "default" })).verdict, "allow");
  assert.equal(decide(policy, [], req()).verdict, "allow"); // absent means "default"
});
test("masumi allowed for an agent that lists it", () => {
  const as_escrow = req({ agentId: "escrow", assetTransferMethod: "masumi" });
  assert.equal(decide(policy, [], as_escrow).verdict, "allow");
  assert.equal(decide(policy, [], req({ agentId: "escrow", assetTransferMethod: "script" })).rule, "asset_transfer_method");
});
test("parsePolicy rejects bad input", () => {
  assert.throws(() => parsePolicy({ agents: { a: { perTxMax: { lovelace: "1.5" }, allowedPayees: ["*"] } } }));
  assert.throws(() => parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: [] } } }));
  assert.throws(() => parsePolicy({ agents: { a: { perTxMax: { ADA: "1" }, allowedPayees: ["*"] } } }));
  assert.throws(() =>
    parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], allowedAssetTransferMethods: ["masumi2"] } } }),
  );
  assert.throws(() =>
    parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], allowedAssetTransferMethods: [] } } }),
  );
});
test("resource allowlist: exact, prefix, and fail closed when unreported", () => {
  const p = parsePolicy({
    agents: {
      a: {
        perTxMax: { lovelace: "5000000" },
        allowedPayees: ["*"],
        allowedResources: ["https://api.example.com/v1/*", "https://exact.example.com/one"],
      },
    },
  });
  const r = (over: Record<string, unknown>) => ({ agentId: "a", payTo: PAYEE, asset: "lovelace", amount: 1_000_000n, reason: "buy data", now: T0, ...over });
  assert.equal(decide(p, [], r({ resource: "https://api.example.com/v1/quote" })).verdict, "allow");
  assert.equal(decide(p, [], r({ resource: "https://exact.example.com/one" })).verdict, "allow");
  assert.equal(decide(p, [], r({ resource: "https://exact.example.com/two" })).rule, "resource");
  assert.equal(decide(p, [], r({ resource: "https://evil.example.com/v1/quote" })).rule, "resource");
  // the prefix keeps its slash, so a sibling path that merely starts with the same characters loses
  assert.equal(decide(p, [], r({ resource: "https://api.example.com/v1evil/quote" })).rule, "resource");
  // ".." begins with the prefix as a string but not as a request
  assert.equal(decide(p, [], r({ resource: "https://api.example.com/v1/../admin" })).rule, "resource");
  // a payment that names no resource cannot be checked, so it is refused
  assert.equal(decide(p, [], r({})).rule, "resource");
  assert.equal(decide(p, [], r({ resource: "not a url" })).rule, "resource");
});
test("resource allowlist by MCP tool: an entry with #<tool> allows that tool only, one without allows the server", () => {
  const p = parsePolicy({
    agents: {
      a: {
        perTxMax: { lovelace: "5000000" },
        allowedPayees: ["*"],
        allowedResources: ["https://tools.example.com/mcp#quote", "https://tools.example.com/v2/*#report", "https://open.example.com/mcp"],
      },
    },
  });
  const r = (resource?: string) => ({ agentId: "a", payTo: PAYEE, asset: "lovelace", amount: 1_000_000n, reason: "buy data", now: T0, ...(resource ? { resource } : {}) });
  assert.equal(decide(p, [], r(mcpResource("https://tools.example.com/mcp", "quote"))).verdict, "allow");
  const report = decide(p, [], r(mcpResource("https://tools.example.com/mcp", "report")));
  assert.equal(report.rule, "resource");
  assert.match(String(report.detail), /mcp#report not in allowlist/);
  // a prefix entry carries its tool too
  assert.equal(decide(p, [], r(mcpResource("https://tools.example.com/v2/mcp", "report"))).verdict, "allow");
  assert.equal(decide(p, [], r(mcpResource("https://tools.example.com/v2/mcp", "quote"))).rule, "resource");
  // the server named without a tool is not the tool: a tool entry does not let the bare URL through
  assert.equal(decide(p, [], r("https://tools.example.com/mcp")).rule, "resource");
  // an entry without a tool still allows every tool on that server, as before
  assert.equal(decide(p, [], r(mcpResource("https://open.example.com/mcp", "anything"))).verdict, "allow");
  assert.equal(decide(p, [], r("https://open.example.com/mcp")).verdict, "allow");
  // tool names are compared whole, after decoding, so neither a longer name nor an escape gets in
  assert.equal(decide(p, [], r(mcpResource("https://tools.example.com/mcp", "quote2"))).rule, "resource");
  assert.equal(decide(p, [], r("https://tools.example.com/mcp#%71uote")).verdict, "allow");
  assert.equal(decide(p, [], r("https://tools.example.com/mcp#%E0%A4%A")).rule, "resource");
  // a fragment on the server URL is replaced, not stacked
  assert.equal(mcpResource("https://tools.example.com/mcp#x", "quote"), "https://tools.example.com/mcp#quote");
  assert.equal(mcpResource("https://tools.example.com/mcp", "a b#c"), "https://tools.example.com/mcp#a%20b%23c");
  // a plain fetch drops its fragment, so it cannot pass for a tool call
  assert.equal(withoutFragment("https://tools.example.com/mcp#quote"), "https://tools.example.com/mcp");
  assert.equal(withoutFragment("https://api.example.com/x?q=1"), "https://api.example.com/x?q=1");
});
test("parsePolicy checks the tool part of an allowedResources entry", () => {
  const withEntry = (entry: string) => () =>
    parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], allowedResources: [entry] } } });
  assert.doesNotThrow(withEntry("https://tools.example.com/mcp#quote"));
  assert.doesNotThrow(withEntry("https://tools.example.com/*#quote"));
  assert.throws(withEntry("https://tools.example.com/mcp#"), /names an MCP tool that is empty/);
  assert.throws(withEntry("https://tools.example.com/mcp#" + "x".repeat(201)), /longer than 200/);
  assert.throws(withEntry("quote"), /must be an http\(s\) URL/);
  assert.throws(withEntry("#quote"), /must be an http\(s\) URL/);
});
test("resource allowlist is optional and [\"*\"] means any", () => {
  const any = parsePolicy({ agents: { a: { perTxMax: { lovelace: "5000000" }, allowedPayees: ["*"], allowedResources: ["*"] } } });
  const none = parsePolicy({ agents: { a: { perTxMax: { lovelace: "5000000" }, allowedPayees: ["*"] } } });
  const r = (over: Record<string, unknown>) => ({ agentId: "a", payTo: PAYEE, asset: "lovelace", amount: 1_000_000n, reason: "buy data", now: T0, ...over });
  assert.equal(decide(any, [], r({ resource: "https://anywhere.example.com/x" })).verdict, "allow");
  assert.equal(decide(none, [], r({})).verdict, "allow");
});
test("parsePolicy validates network and allowedResources", () => {
  assert.equal(parsePolicy({ network: "cardano:mainnet", agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"] } } }).network, "cardano:mainnet");
  assert.throws(() => parsePolicy({ network: "mainnet", agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"] } } }));
  assert.throws(() => parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], allowedResources: [] } } }));
  assert.throws(() => parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], allowedResources: ["ftp://x/y"] } } }));
});
test("parsePolicy rejects a misspelled field instead of ignoring it", () => {
  // `approvalabove` would otherwise parse as "this agent never needs approval".
  assert.throws(
    () => parsePolicy({ agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], approvalabove: { lovelace: "1" } } } }),
    /unknown field "approvalabove"/,
  );
});
test("parsePolicy rejects a cap for an asset that is never allowed", () => {
  // A malformed asset id is already caught; this is the valid-but-absent one, which is what
  // copying a policy between networks leaves behind. The asset is denied outright, so a dailyMax
  // or threshold for it silently does nothing.
  const base = { perTxMax: { lovelace: "5000000" }, allowedPayees: ["*"] };
  assert.throws(
    () => parsePolicy({ agents: { a: { ...base, dailyMax: { [USDM]: "9" } } } }),
    /dailyMax for ".*", which is not in perTxMax/,
  );
  assert.throws(
    () => parsePolicy({ agents: { a: { ...base, approvalAbove: { [USDM]: "9" } } } }),
    /approvalAbove for ".*", which is not in perTxMax/,
  );
  assert.doesNotThrow(() => parsePolicy({ agents: { a: { ...base, dailyMax: { lovelace: "9" } } } }));
});
test("a zero amount is denied", () => {
  // signerd's wire validation allows "0" through, so this is the rule that stops it.
  assert.equal(decide(policy, [], req({ amount: 0n })).rule, "amount");
  assert.equal(decide(policy, [], req({ amount: -1n })).rule, "amount");
});

// ---- batch-settlement ----------------------------------------------------------------------

const KEY = "cd8bede8affbab812d2b81a6739f69bdf53fa2a297efb10147243385";
const OTHER_KEY = "ab".repeat(28);
const batchPolicy = parsePolicy({
  agents: {
    micro: {
      perTxMax: { lovelace: "5000000", [USDM]: "10000" },
      dailyMax: { [USDM]: "20000" },
      approvalAbove: { [USDM]: "5000" },
      allowedPayees: [PAYEE],
      maxPerHour: 2,
      allowedSchemes: ["exact", "batch-settlement"],
      allowedProviderKeys: [KEY],
      channelDepositMax: { [USDM]: "1000000", lovelace: "5000000" },
      channelLockedMax: { [USDM]: "2000000", lovelace: "6000000" },
      maxWithdrawDelay: 3600,
      maxVouchersPerHour: 3,
    },
  },
});
const voucher = (over: Partial<Parameters<typeof decide>[2]> = {}) => ({
  agentId: "micro", payTo: PAYEE, asset: USDM, amount: 1_000n, reason: "one datum", scheme: "batch-settlement", providerKey: KEY, now: T0, ...over,
});

test("batch-settlement is off unless listed", () => {
  // scanner lists no schemes: exact only, as before this existed.
  assert.equal(decide(policy, [], req({ scheme: "batch-settlement", providerKey: KEY })).rule, "scheme");
  assert.equal(decide(batchPolicy, [], voucher()).verdict, "allow");
});
test("a voucher's channel must name an allowed provider key, whatever payTo says", () => {
  // The key redeems and the validator does not say where to: an allowed payTo beside a seller's
  // own key would pay whoever holds that key.
  assert.equal(decide(batchPolicy, [], voucher({ providerKey: OTHER_KEY })).rule, "provider_key");
  assert.equal(decide(batchPolicy, [], voucher({ providerKey: undefined })).rule, "provider_key");
  assert.equal(decide(batchPolicy, [], voucher({ payTo: "addr1other" })).rule, "payee");
  const any = parsePolicy({ agents: { a: { perTxMax: { [USDM]: "10000" }, allowedPayees: ["*"], allowedSchemes: ["batch-settlement"], allowedProviderKeys: ["*"] } } });
  assert.equal(decide(any, [], voucher({ agentId: "a", providerKey: OTHER_KEY })).verdict, "allow");
});
test("a voucher's increment counts against perTxMax, dailyMax and approvalAbove like any payment", () => {
  assert.equal(decide(batchPolicy, [], voucher({ amount: 10_001n })).rule, "per_tx_max");
  assert.equal(decide(batchPolicy, [], voucher({ amount: 5_001n })).verdict, "needs_approval");
  const spent: SpendRecord[] = [{ ts: T0 - 60e3, agentId: "micro", asset: USDM, amount: 19_500n, voucher: true }];
  assert.equal(decide(batchPolicy, spent, voucher({ amount: 1_000n })).rule, "daily_max");
  assert.equal(decide(batchPolicy, spent, voucher({ amount: 500n })).verdict, "allow");
});
test("vouchers and transactions have separate hourly limits", () => {
  const vouchers: SpendRecord[] = [1, 2, 3].map(i => ({ ts: T0 - i * 60e3, agentId: "micro", asset: USDM, amount: 1n, voucher: true }));
  const exact = { scheme: undefined, providerKey: undefined, asset: "lovelace", amount: 1_000_000n };
  assert.equal(decide(batchPolicy, vouchers, voucher()).rule, "rate");
  // Three vouchers leave the transaction limit (2) untouched...
  assert.equal(decide(batchPolicy, vouchers, voucher(exact)).verdict, "allow");
  // ...and two transactions leave the voucher limit untouched.
  const txs: SpendRecord[] = [1, 2].map(i => ({ ts: T0 - i * 60e3, agentId: "micro", asset: "lovelace", amount: 1n }));
  assert.equal(decide(batchPolicy, txs, voucher()).verdict, "allow");
  assert.equal(decide(batchPolicy, txs, voucher(exact)).rule, "rate");
  const r = remaining(batchPolicy, [...vouchers, ...txs], "micro", T0)!;
  assert.equal(r.paymentsLastHour, 2);
  assert.equal(r.vouchersLastHour, 3);
  assert.equal(r.maxVouchersPerHour, 3);
  assert.deepEqual(r.allowedSchemes, ["exact", "batch-settlement"]);
});
test("a deposit is bounded by its own limits, not the daily cap", () => {
  const dep = (over: Partial<Parameters<typeof decideDeposit>[1]> = {}) => ({
    agentId: "micro", asset: USDM, amount: 100_000n, reserveLovelace: 2_000_000n, locked: {}, withdrawDelay: 900, ...over,
  });
  // 100,000 is five times dailyMax: it is locked, not spent.
  assert.equal(decideDeposit(batchPolicy, dep()).verdict, "allow");
  assert.equal(decideDeposit(batchPolicy, dep({ amount: 1_000_001n })).rule, "channel_deposit_max");
  assert.equal(decideDeposit(batchPolicy, dep({ locked: { [USDM]: 1_950_000n } })).rule, "channel_locked_max");
  // A token channel's ADA reserve is locked ADA.
  assert.equal(decideDeposit(batchPolicy, dep({ locked: { lovelace: 4_500_000n } })).rule, "channel_locked_max");
  assert.equal(decideDeposit(batchPolicy, dep({ reserveLovelace: 0n, locked: { lovelace: 5_999_999n } })).verdict, "allow");
  assert.equal(decideDeposit(batchPolicy, dep({ withdrawDelay: 3601 })).rule, "withdraw_delay");
  assert.equal(decideDeposit(policy, dep({ agentId: "scanner" })).rule, "scheme");
  const noDeposits = parsePolicy({ agents: { a: { perTxMax: { [USDM]: "10000" }, allowedPayees: ["*"], allowedSchemes: ["batch-settlement"] } } });
  assert.equal(decideDeposit(noDeposits, dep({ agentId: "a" })).rule, "channel_deposit_max");
});
test("the close period defaults to a day at most", () => {
  const p = parsePolicy({
    agents: { a: { perTxMax: { lovelace: "1" }, allowedPayees: ["*"], allowedSchemes: ["batch-settlement"], channelDepositMax: { lovelace: "9" }, channelLockedMax: { lovelace: "9" } } },
  });
  const dep = { agentId: "a", asset: "lovelace", amount: 1n, reserveLovelace: 0n, locked: {}, withdrawDelay: 86_400 };
  assert.equal(decideDeposit(p, dep).verdict, "allow");
  assert.equal(decideDeposit(p, { ...dep, withdrawDelay: 86_401 }).rule, "withdraw_delay");
});
test("parsePolicy checks the batch-settlement fields", () => {
  const base = { perTxMax: { lovelace: "5000000", [USDM]: "1" }, allowedPayees: ["*"] };
  const parse = (over: Record<string, unknown>) => parsePolicy({ agents: { a: { ...base, ...over } } });
  assert.throws(() => parse({ allowedSchemes: ["upto"] }), /unknown scheme "upto"/);
  assert.throws(() => parse({ allowedSchemes: [] }), /non-empty/);
  assert.throws(() => parse({ allowedProviderKeys: ["addr_test1xyz"] }), /key hash/);
  assert.throws(() => parse({ allowedProviderKeys: [KEY.toUpperCase()] }), /key hash/);
  assert.throws(() => parse({ maxWithdrawDelay: 899 }), /900 to 2592000/);
  assert.throws(() => parse({ maxWithdrawDelay: 2_592_001 }), /900 to 2592000/);
  assert.throws(() => parse({ maxVouchersPerHour: 0 }), /positive integer/);
  assert.throws(() => parse({ channelDepositMax: { lovelace: "1.5" } }), /decimal integer/);
  // Limits for an asset the agent can never pay in are typos, as for dailyMax...
  const OTHER = "ff".repeat(28) + ".00";
  assert.throws(() => parse({ channelDepositMax: { [OTHER]: "9" } }), /channelDepositMax for ".*", which is not in perTxMax/);
  assert.throws(() => parse({ channelLockedMax: { [OTHER]: "9" } }), /channelLockedMax for ".*", which is not in perTxMax/);
  // ...except lovelace in channelLockedMax: a token channel locks its ADA reserve regardless.
  const tokenOnly = { perTxMax: { [USDM]: "1" }, allowedPayees: ["*"], channelLockedMax: { lovelace: "9", [USDM]: "9" } };
  assert.doesNotThrow(() => parsePolicy({ agents: { a: tokenOnly } }));
  assert.doesNotThrow(() => parse({ allowedSchemes: ["batch-settlement"], allowedProviderKeys: ["*", KEY], maxWithdrawDelay: 900 }));
});

// ---- the ADA that leaves with a token payment ---------------------------------------------------

const withCaps = parsePolicy({
  agents: {
    // Token payments, and the lovelace caps they need for their fee and min-UTxO ADA.
    capped: {
      perTxMax: { [USDM]: "5000000", lovelace: "2000000" },
      dailyMax: { lovelace: "3000000" },
      allowedPayees: ["*"],
    },
    // Token payments with no lovelace caps at all.
    bare: { perTxMax: { [USDM]: "5000000" }, allowedPayees: ["*"] },
    // Lovelace payments, whose fee leaves in the same transaction.
    ada: { perTxMax: { lovelace: "5000000" }, dailyMax: { lovelace: "12000000" }, allowedPayees: ["*"] },
  },
});
const cost = (over: Partial<Parameters<typeof decideOverhead>[2]> = {}) => ({
  agentId: "capped", asset: USDM, amount: 1n, overhead: 1_331_843n, now: T0, ...over,
});
const rec = (over: Partial<SpendRecord>): SpendRecord => ({ ts: T0 - 1000, agentId: "capped", asset: "lovelace", amount: 1n, ...over });

test("mainnet refuses a token payment from an agent with no lovelace caps, before it can be queued", () => {
  const tokens = { agentId: "bare", payTo: PAYEE, asset: USDM, amount: 1n, reason: "pay for data api", now: T0 };
  const d = decide(withCaps, [], { ...tokens, mainnet: true });
  assert.equal(d.verdict, "deny");
  assert.equal(d.rule, "lovelace_caps");
  assert.match(d.detail!, /token payments also spend ADA \(fee \+ min-UTxO\); declare lovelace caps/);
  assert.equal(d.detail, LOVELACE_CAPS_DETAIL);
  // The same payment off mainnet goes ahead, as it always did.
  assert.equal(decide(withCaps, [], tokens).verdict, "allow");
  assert.equal(decide(withCaps, [], { ...tokens, mainnet: false }).verdict, "allow");
  // And with lovelace caps declared, mainnet allows it.
  assert.equal(decide(withCaps, [], { ...tokens, agentId: "capped", mainnet: true }).verdict, "allow");
});

test("mainnet's lovelace-caps rule is about token payments only", () => {
  // A lovelace payment needs lovelace caps to be allowed at all; and a voucher moves no ADA until redeemed.
  assert.equal(decide(withCaps, [], { agentId: "ada", payTo: PAYEE, asset: "lovelace", amount: 1n, reason: "pay for data api", now: T0, mainnet: true }).verdict, "allow");
});

test("a token payment's fee and min-UTxO ADA are judged against the lovelace caps", () => {
  assert.equal(decideOverhead(withCaps, [], cost()).verdict, "allow");
  // Per transaction: one lovelace above perTxMax is refused, at it is not.
  assert.equal(decideOverhead(withCaps, [], cost({ overhead: 2_000_000n })).verdict, "allow");
  const big = decideOverhead(withCaps, [], cost({ overhead: 2_000_001n }));
  assert.equal(big.rule, "overhead_per_tx_max");
  assert.match(big.detail!, /2000001 lovelace leaves with this transaction \(2000001 of fee and min-UTxO ADA\) > perTxMax 2000000/);
});

test("the overhead is spent against the rolling daily cap, and earlier overhead counts", () => {
  const one = rec({ amount: 1_331_843n, overhead: true });
  assert.equal(decideOverhead(withCaps, [one], cost()).verdict, "allow"); // 2.66M of 3M
  const d = decideOverhead(withCaps, [one, { ...one }], cost()); // 2.66M + 1.33M > 3M
  assert.equal(d.rule, "overhead_daily_max");
  assert.match(d.detail!, /spent 2663686 \+ 1331843 \(1331843 of fee and min-UTxO ADA\) > dailyMax 3000000 \(lovelace, rolling 24h\)/);
  // A day later it has rolled off.
  const old = [one, { ...one }].map(r => ({ ...r, ts: T0 - 25 * 3600e3 }));
  assert.equal(decideOverhead(withCaps, old, cost()).verdict, "allow");
  // Another agent's does not count against this one.
  assert.equal(decideOverhead(withCaps, [one, { ...one }].map(r => ({ ...r, agentId: "ada" })), cost()).verdict, "allow");
});

test("a lovelace payment is judged with its fee: the cap is on what leaves, not on the amount alone", () => {
  const pay = (amount: bigint, overhead: bigint, over: Partial<SpendRecord>[] = []) =>
    decideOverhead(withCaps, over.map(o => rec({ agentId: "ada", ...o })), { agentId: "ada", asset: "lovelace", amount, overhead, now: T0 });
  assert.equal(pay(4_800_000n, 180_000n).verdict, "allow");
  assert.equal(pay(5_000_000n, 0n).verdict, "allow");
  // decide() let 5 ADA through, since it is not above perTxMax; the 0.18 ADA fee takes the transaction past it.
  assert.equal(pay(5_000_000n, 180_000n).rule, "overhead_per_tx_max");
  // The day: 12M cap, 11.9M spent already; a 0.1M payment fits on its own, its fee does not.
  assert.equal(pay(100_000n, 180_000n, [{ amount: 11_900_000n }]).rule, "overhead_daily_max");
  assert.equal(pay(100_000n, 0n, [{ amount: 11_900_000n }]).verdict, "allow");
});

test("with no lovelace caps, mainnet refuses a token payment and everywhere else goes ahead", () => {
  const d = decideOverhead(withCaps, [], cost({ agentId: "bare", mainnet: true }));
  assert.equal(d.rule, "lovelace_caps");
  assert.equal(d.detail, LOVELACE_CAPS_DETAIL);
  assert.equal(decideOverhead(withCaps, [], cost({ agentId: "bare" })).verdict, "allow");
  assert.equal(decideOverhead(withCaps, [], cost({ agentId: "bare", overhead: 99_999_999_999n })).verdict, "allow");
  assert.equal(decideOverhead(withCaps, [], cost({ agentId: "nobody" })).rule, "unknown_agent");
});

test("the overhead is spend, not a payment: it does not use up the hourly rate", () => {
  const p = parsePolicy({ agents: { a: { perTxMax: { lovelace: "5000000" }, dailyMax: { lovelace: "50000000" }, allowedPayees: ["*"], maxPerHour: 2 } } });
  const payment = (n: number): SpendRecord[] => [
    { ts: T0 - n * 60e3, agentId: "a", asset: "lovelace", amount: 1_000_000n },
    { ts: T0 - n * 60e3, agentId: "a", asset: "lovelace", amount: 180_000n, overhead: true },
  ];
  const r = { agentId: "a", payTo: PAYEE, asset: "lovelace", amount: 1_000_000n, reason: "pay for data api", now: T0 };
  // One payment, two records: a second payment is still within maxPerHour 2...
  assert.equal(decide(p, payment(1), r).verdict, "allow");
  assert.equal(remaining(p, payment(1), "a", T0)!.paymentsLastHour, 1);
  // ...and the third is not.
  assert.equal(decide(p, [...payment(1), ...payment(2)], r).rule, "rate");
  // But the overhead is in the day's lovelace: 1.18M, not 1M.
  assert.equal(remaining(p, payment(1), "a", T0)!.assets.lovelace.dailySpent, "1180000");
});

test("decideParty refuses who-and-what before any amount is known", () => {
  const { amount: _a, now: _n, ...party } = voucher();
  assert.equal(decideParty(batchPolicy, party), undefined);
  assert.equal(decideParty(batchPolicy, { ...party, providerKey: OTHER_KEY })?.rule, "provider_key");
  assert.equal(decideParty(batchPolicy, { ...party, payTo: "addr1other" })?.rule, "payee");
  assert.equal(decideParty(batchPolicy, { ...party, asset: "not.allowed" })?.rule, "asset");
  assert.equal(decideParty(batchPolicy, { ...party, agentId: "nope" })?.rule, "unknown_agent");
  assert.equal(decideParty(policy, { ...party, agentId: "scanner" })?.rule, "scheme");
});
test("decideParty never refuses for the amount, the ledger or the rate: those wait for decide", () => {
  // A voucher over every cap: the party rules let it through, decide refuses it.
  const over = voucher({ amount: 10_000_000n });
  const { amount: _a, now: _n, ...party } = over;
  assert.equal(decideParty(batchPolicy, party), undefined);
  assert.equal(decide(batchPolicy, [], over).rule, "per_tx_max");
});
test("decide refuses exactly as decideParty does when a party rule fails", () => {
  for (const over of [{ providerKey: OTHER_KEY }, { payTo: "addr1other" }, { asset: "not.allowed" }, { reason: "x" }]) {
    const { amount: _a, now: _n, ...party } = voucher(over);
    assert.deepEqual(decide(batchPolicy, [], voucher(over)), decideParty(batchPolicy, party));
  }
});
