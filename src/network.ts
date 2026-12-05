/**
 * Which chain a network id names, and where its public providers live. Pure logic: no chain, no
 * keys, no I/O.
 *
 * `cardano:preview` is a real testnet, and "not preprod, so mainnet" pointed a preview wallet at
 * mainnet Koios — where its address holds nothing, which reads as an empty wallet rather than as
 * the wrong one. Every place that turns a network id into a URL goes through here.
 */
export type CardanoNetworkName = "mainnet" | "preprod" | "preview";

/** CAIP-2 ids, and the CIP-34 aliases the SDK also accepts. */
const NAMES: Record<string, CardanoNetworkName> = {
  "cardano:mainnet": "mainnet",
  "cardano:preprod": "preprod",
  "cardano:preview": "preview",
  "cip34:1-764824073": "mainnet",
  "cip34:0-1": "preprod",
  "cip34:0-2": "preview",
};

export const KNOWN_NETWORKS = Object.keys(NAMES);

export function networkName(network: string): CardanoNetworkName {
  const name = NAMES[network];
  if (!name) throw new Error(`unknown Cardano network "${network}" (known: ${KNOWN_NETWORKS.join(", ")})`);
  return name;
}

export const isMainnet = (network: string): boolean => networkName(network) === "mainnet";

/** Two ids name the same chain when they resolve to the same name; unknown ids match nothing. */
export function sameNetwork(a: string, b: string): boolean {
  return a in NAMES && b in NAMES && NAMES[a] === NAMES[b];
}

export function koiosBaseUrl(network: string): string {
  const name = networkName(network);
  return name === "mainnet" ? "https://api.koios.rest/api/v1" : `https://${name}.koios.rest/api/v1`;
}

/**
 * Blockfrost's own hosts, unless `BLOCKFROST_BASE_URL_<NETWORK>` names another one: Blockfrost is
 * shutting down (preview 2026-12-15, preprod 2026-12-30, mainnet 2027-01-31), and Blockfrost-compatible
 * providers such as Demeter serve the same API from their own hosts. The override is per network, so
 * a preprod endpoint cannot end up serving a mainnet wallet — the wrong chain reads as an empty wallet.
 */
export function blockfrostBaseUrl(network: string, env: Record<string, string | undefined> = process.env): string {
  const name = networkName(network);
  const variable = `BLOCKFROST_BASE_URL_${name.toUpperCase()}`;
  const override = env[variable]?.trim();
  if (!override) return `https://cardano-${name}.blockfrost.io/api/v0`;
  let url: URL;
  try {
    url = new URL(override);
  } catch {
    throw new Error(`${variable} is not a URL: "${override}"`);
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  // The provider answers balances and protocol parameters; over plain http anyone on the path does.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    throw new Error(`${variable} must be https (plain http only on localhost): "${override}"`);
  if (url.search || url.hash) throw new Error(`${variable} must be a base URL with no query or fragment: "${override}"`);
  return override.replace(/\/+$/, "");
}
