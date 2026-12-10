import { logger as structuredLogger } from '../services/logger.js';
import express from "express";
import { authenticateToken } from "../middleware/auth.js";
import { requireRole } from "../middleware/authorization.js";
import { getPayout, getRequiredApprovals } from "../services/flowService.js";
import {
    getTreasuryPayoutIds,
    getTreasurySummary,
} from "../services/flowTreasuryService.js";
import { deriveTreasuryPayoutStatus } from "../services/treasuryAccounting.js";

const router = express.Router();

/**
 * GET /api/org/treasury/accounting
 * Return the on-chain balance breakdown and a cursor-paged list of proposals.
 */
router.get("/accounting", authenticateToken, requireRole("organization"), async (req, res) => {
    try {
        const limitValue = Number.parseInt(req.query.limit, 10);
        const limit = Number.isInteger(limitValue) ? Math.min(Math.max(limitValue, 1), 50) : 25;
        const before = req.query.before == null ? null : String(req.query.before);
        if (before !== null && (!/^\d+$/.test(before) || BigInt(before) < 1n)) {
            return res.status(400).json({ error: "before must be a positive payout ID" });
        }

        const [summary, ids, requiredApprovals] = await Promise.all([
            getTreasurySummary(),
            getTreasuryPayoutIds(),
            getRequiredApprovals(),
        ]);
        const eligibleIds = before === null
            ? ids
            : ids.filter(id => BigInt(id) < BigInt(before));
        const selectedIds = eligibleIds.slice(-limit).reverse();
        const payouts = (await Promise.all(selectedIds.map(id => getPayout(id))))
            .filter(Boolean)
            .map(record => ({
                ...record,
                status: deriveTreasuryPayoutStatus(record, requiredApprovals),
                approvalCount: record.approvals.length,
                requiredApprovals,
            }));

        const hasMore = eligibleIds.length > selectedIds.length;
        return res.json({
            success: true,
            summary,
            payouts,
            pagination: {
                limit,
                nextCursor: hasMore && selectedIds.length > 0 ? selectedIds[selectedIds.length - 1] : null,
            },
        });
    } catch (error) {
        structuredLogger.error('treasury.accounting.failed');
        return res.status(500).json({
            error: "Unable to retrieve treasury accounting",
            message: error.message,
        });
    }
});

export default router;
