import * as fcl from "@onflow/fcl";
import { normalizeTreasurySummary } from "./treasuryAccounting.js";

const FLOW_ADDRESS = process.env.FLOW_ADDRESS;
const CONTRACT_ADDRESS = process.env.FLOW_CONTRACT_ADDRESS || FLOW_ADDRESS;

fcl.config({
    "accessNode.api": "https://rest-testnet.onflow.org",
    "flow.network": "testnet",
});

function requireTreasuryConfig() {
    if (!FLOW_ADDRESS || !CONTRACT_ADDRESS) {
        throw new Error("Missing FLOW_ADDRESS or FLOW_CONTRACT_ADDRESS configuration");
    }
}

function unwrap(value) {
    return value && typeof value === "object" && "value" in value ? value.value : value;
}

/**
 * Read the treasury's live FLOW vault balance through its public capability.
 */
export async function getTreasuryBalance() {
    requireTreasuryConfig();
    const value = await fcl.query({
        cadence: `
            import KineticPayout from ${CONTRACT_ADDRESS}
            access(all) fun main(treasuryAccount: Address): UFix64 {
                let treasury = getAccount(treasuryAccount)
                    .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)
                    .borrow()
                    ?? panic("Could not borrow treasury reference")
                return treasury.getBalance()
            }
        `,
        args: (arg, t) => [arg(FLOW_ADDRESS, t.Address)],
    });
    return String(unwrap(value));
}

/**
 * Read and reconcile the authoritative on-chain treasury accounting totals.
 */
export async function getTreasurySummary() {
    requireTreasuryConfig();
    const result = await fcl.query({
        cadence: `
            import KineticPayout from ${CONTRACT_ADDRESS}
            access(all) fun main(treasuryAccount: Address): KineticPayout.TreasurySummary {
                let treasury = getAccount(treasuryAccount)
                    .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)
                    .borrow()
                    ?? panic("Could not borrow treasury reference")
                return treasury.getTreasurySummary()
            }
        `,
        args: (arg, t) => [arg(FLOW_ADDRESS, t.Address)],
    });

    return normalizeTreasurySummary({
        totalDeposited: unwrap(result.totalDeposited),
        totalReserved: unwrap(result.totalReserved),
        totalPaidOut: unwrap(result.totalPaidOut),
        vaultBalance: unwrap(result.vaultBalance),
        payoutCount: unwrap(result.payoutCount),
    });
}

/** Return all on-chain proposal IDs; callers can page the resulting records. */
export async function getTreasuryPayoutIds() {
    requireTreasuryConfig();
    const result = await fcl.query({
        cadence: `
            import KineticPayout from ${CONTRACT_ADDRESS}
            access(all) fun main(treasuryAccount: Address): [UInt64] {
                let treasury = getAccount(treasuryAccount)
                    .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)
                    .borrow()
                    ?? panic("Could not borrow treasury reference")
                return treasury.getPayoutIds()
            }
        `,
        args: (arg, t) => [arg(FLOW_ADDRESS, t.Address)],
    });
    return (result || []).map(value => String(unwrap(value))).sort((a, b) => BigInt(a) < BigInt(b) ? -1 : 1);
}
