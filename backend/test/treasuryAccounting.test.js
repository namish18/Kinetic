import { test } from "node:test";
import assert from "node:assert/strict";
import {
    deriveTreasuryPayoutStatus,
    normalizeTreasurySummary,
} from "../services/treasuryAccounting.js";

test("calculates available treasury funds after reservations", () => {
    assert.deepEqual(normalizeTreasurySummary({
        totalDeposited: "100.00000000",
        totalReserved: "25.50000000",
        totalPaidOut: "10.00000000",
        vaultBalance: "90.00000000",
        payoutCount: 3,
    }), {
        totalDeposited: "100.00000000",
        totalReserved: "25.50000000",
        totalPaidOut: "10.00000000",
        vaultBalance: "90.00000000",
        availableBalance: "64.50000000",
        remainingBalance: "64.50000000",
        payoutCount: 3,
    });
});

test("rejects a summary when deposits and executed payouts do not reconcile", () => {
    assert.throws(() => normalizeTreasurySummary({
        totalDeposited: "100.00000000",
        totalReserved: "10.00000000",
        totalPaidOut: "20.00000000",
        vaultBalance: "85.00000000",
        payoutCount: 2,
    }), /invariant failed/);
});

test("rejects reservations larger than the current vault balance", () => {
    assert.throws(() => normalizeTreasurySummary({
        totalDeposited: "10.00000000",
        totalReserved: "11.00000000",
        totalPaidOut: "0.00000000",
        vaultBalance: "10.00000000",
        payoutCount: 1,
    }), /reservations exceed/);
});

test("derives proposal, approval, execution, and rejection states", () => {
    assert.equal(deriveTreasuryPayoutStatus({ approvals: [], executed: false, cancelled: false }, 2), "proposed");
    assert.equal(deriveTreasuryPayoutStatus({ approvals: ["0x1"], executed: false, cancelled: false }, 2), "partially_approved");
    assert.equal(deriveTreasuryPayoutStatus({ approvals: ["0x1", "0x2"], executed: false, cancelled: false }, 2), "approved");
    assert.equal(deriveTreasuryPayoutStatus({ approvals: ["0x1", "0x2"], executed: true, cancelled: false }, 2), "executed");
    assert.equal(deriveTreasuryPayoutStatus({ approvals: [], executed: false, cancelled: true }, 2), "rejected");
});
