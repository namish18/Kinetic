const FLOW_SCALE = 100_000_000n;

function toUnits(value, field) {
    const raw = String(value);
    if (!/^\d+(?:\.\d{1,8})?$/.test(raw)) {
        throw new TypeError(`${field} must be a non-negative FLOW decimal with at most 8 places`);
    }
    const [whole, fraction = ""] = raw.split(".");
    return BigInt(whole) * FLOW_SCALE + BigInt(fraction.padEnd(8, "0"));
}

function fromUnits(units) {
    return `${units / FLOW_SCALE}.${(units % FLOW_SCALE).toString().padStart(8, "0")}`;
}

/**
 * Validate and normalize the on-chain accounting invariant:
 * deposits - executed payouts = vault balance, and available = vault - reserved.
 */
export function normalizeTreasurySummary(summary) {
    if (!summary || typeof summary !== "object") {
        throw new TypeError("A treasury summary is required");
    }

    const deposited = toUnits(summary.totalDeposited, "totalDeposited");
    const reserved = toUnits(summary.totalReserved, "totalReserved");
    const paidOut = toUnits(summary.totalPaidOut, "totalPaidOut");
    const vault = toUnits(summary.vaultBalance, "vaultBalance");

    if (paidOut > deposited || deposited - paidOut !== vault) {
        throw new Error("Treasury accounting invariant failed: deposits minus payouts must equal the vault balance");
    }
    if (reserved > vault) {
        throw new Error("Treasury accounting invariant failed: reservations exceed the vault balance");
    }

    return {
        totalDeposited: fromUnits(deposited),
        totalReserved: fromUnits(reserved),
        totalPaidOut: fromUnits(paidOut),
        vaultBalance: fromUnits(vault),
        availableBalance: fromUnits(vault - reserved),
        remainingBalance: fromUnits(vault - reserved),
        payoutCount: Number(summary.payoutCount),
    };
}

export function deriveTreasuryPayoutStatus(record, requiredApprovals) {
    if (!record || !Number.isSafeInteger(requiredApprovals) || requiredApprovals < 1) {
        throw new TypeError("A payout record and positive approval threshold are required");
    }
    if (record.cancelled) return "rejected";
    if (record.executed) return "executed";
    const approvals = Array.isArray(record.approvals) ? record.approvals.length : 0;
    if (approvals >= requiredApprovals) return "approved";
    return approvals > 0 ? "partially_approved" : "proposed";
}
