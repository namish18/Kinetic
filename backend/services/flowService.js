import * as fcl from '@onflow/fcl';
import { SHA3 } from 'sha3';
import EC from 'elliptic';
import { logger } from './logger.js';

const ec = new EC.ec('p256');
fcl.config({ "accessNode.api": "https://rest-testnet.onflow.org", "flow.network": "testnet" });

const FLOW_ADDRESS = process.env.FLOW_ADDRESS;
const PRIVATE_KEY = process.env.FLOW_PRIVATE_KEY;
const CONTRACT_ADDRESS = process.env.FLOW_CONTRACT_ADDRESS || FLOW_ADDRESS;

export class PayoutSubmissionError extends Error {
    constructor(message, outcome, options = {}) {
        super(message, options);
        this.name = 'PayoutSubmissionError';
        this.outcome = outcome;
        this.code = outcome === 'pre_submission' ? 'FLOW_PRE_SUBMISSION_FAILURE' : 'FLOW_OUTCOME_INDETERMINATE';
    }
}

function requireFlowReadConfig() {
    if (!FLOW_ADDRESS || !CONTRACT_ADDRESS) {
        throw new Error("Missing FLOW_ADDRESS or FLOW_CONTRACT_ADDRESS configuration");
    }
}
function requireFlowCredentials() {
    requireFlowReadConfig();
    if (!PRIVATE_KEY) throw new Error("Missing FLOW_PRIVATE_KEY configuration");
}
function signWithKey(privateKey, message) {
    const key = ec.keyFromPrivate(Buffer.from(privateKey.replace(/^0x/, ""), "hex"));
    const hash = new SHA3(256).update(Buffer.from(message, "hex")).digest();
    const signature = key.sign(hash);
    return Buffer.concat([
        signature.r.toArrayLike(Buffer, "be", 32),
        signature.s.toArrayLike(Buffer, "be", 32),
    ]).toString("hex");
}
const authorizationFunction = async account => {
    requireFlowCredentials();
    return {
        ...account, tempId: `${FLOW_ADDRESS}-0`, addr: fcl.sansPrefix(FLOW_ADDRESS), keyId: 0,
        signingFunction: async signable => ({
            addr: fcl.withPrefix(FLOW_ADDRESS), keyId: 0,
            signature: signWithKey(PRIVATE_KEY, signable.message),
        }),
    };
};
function unwrap(value) {
    return value && typeof value === "object" && "value" in value ? value.value : value;
}
function payoutIdFrom(details) {
    const event = (details?.events || []).find(item => String(item.type || "").endsWith(".PayoutProposed"));
    const id = unwrap(event?.data?.id);
    return id == null ? null : String(id);
}
async function mutateAndSeal(cadence, args) {
    requireFlowCredentials();
    const transactionId = await fcl.mutate({
        cadence, args, payer: authorizationFunction, proposer: authorizationFunction,
        authorizations: [authorizationFunction], limit: 999,
    });
    logger.info('flow.transaction.submitted', { transactionId });
    const details = await fcl.tx(transactionId).onceSealed();
    if (details?.errorMessage) throw new Error(details.errorMessage);
    if (details?.statusString && details.statusString !== "SEALED") {
        throw new Error(`Flow transaction did not seal (status: ${details.statusString})`);
    }
    return { transactionId, details };
}

/** Submit a single-recipient payout proposal and return its on-chain payout ID. */
export async function proposePayout(contributorAddress, amountFlow, { classifyOutcome = false } = {}) {
    let amount;
    try {
        requireFlowCredentials();
        if (!/^0x[0-9a-fA-F]{16}$/.test(String(contributorAddress))) {
            throw new TypeError("A valid Flow address is required");
        }
        amount = Number(amountFlow);
        if (!Number.isFinite(amount) || amount <= 0) throw new TypeError("Payout amount must be positive");
    } catch (error) {
        if (!classifyOutcome) throw error;
        throw new PayoutSubmissionError('Payout was rejected before Flow submission.', 'pre_submission', { cause: error });
    }
    const cadence = `
        import KineticPayout from ${CONTRACT_ADDRESS}
        transaction(contributorArg: Address, amountArg: UFix64) {
            prepare(signer: auth(BorrowValue) &Account) {
                let treasury = signer.storage.borrow<&KineticPayout.OrgTreasury>(
                    from: /storage/OrgTreasury
                ) ?? panic("Signer does not have an OrgTreasury setup in their storage")

                let payouts: {Address: UFix64} = { contributorArg: amountArg }
                treasury.submitPayout(amounts: payouts, proposer: signer)
            }
        }
    `;
    try {
        const { transactionId, details } = await mutateAndSeal(cadence, (arg, t) => [
            arg(contributorAddress, t.Address), arg(amount.toFixed(8), t.UFix64),
        ]);
        const payoutId = payoutIdFrom(details);
        if (!payoutId) {
            const error = new Error('Sealed proposal did not emit a PayoutProposed ID');
            if (classifyOutcome) {
                throw new PayoutSubmissionError('Sealed Flow response did not confirm a payout proposal.', 'indeterminate', { cause: error });
            }
            throw error;
        }
        return { success: true, payoutId, transactionId, details };
    } catch (error) {
        if (error instanceof PayoutSubmissionError) throw error;
        if (!classifyOutcome) throw error;
        // Once fcl.mutate is invoked, a rejected promise can mean the node accepted
        // the transaction but the response was lost. Treat every such error as unknown.
        throw new PayoutSubmissionError('Flow submission outcome is unknown.', 'indeterminate', { cause: error });
    }
}

export async function getPayout(payoutId) {
    requireFlowReadConfig();
    const id = String(payoutId);
    if (!/^\d+$/.test(id) || BigInt(id) < 1n) throw new TypeError("Payout ID must be a positive integer");
    const [record, executed, cancelled] = await Promise.all([
        fcl.query({
            cadence: `
                import KineticPayout from ${CONTRACT_ADDRESS}
                access(all) fun main(treasuryAccount: Address, id: UInt64): KineticPayout.PayoutRecord? {
                    let treasury = getAccount(treasuryAccount).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow()
                        ?? panic("Could not borrow treasury reference")
                    return treasury.getPayout(id: id)
                }
            `,
            args: (arg, t) => [arg(FLOW_ADDRESS, t.Address), arg(id, t.UInt64)],
        }),
        fcl.query({
            cadence: `
                import KineticPayout from ${CONTRACT_ADDRESS}
                access(all) fun main(treasuryAccount: Address, id: UInt64): Bool {
                    let treasury = getAccount(treasuryAccount).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow()
                        ?? panic("Could not borrow treasury reference")
                    let payout = treasury.getPayout(id: id)
                    if payout == nil { return false }
                    return payout!.isExecuted()
                }
            `,
            args: (arg, t) => [arg(FLOW_ADDRESS, t.Address), arg(id, t.UInt64)],
        }),
        fcl.query({
            cadence: `
                import KineticPayout from ${CONTRACT_ADDRESS}
                access(all) fun main(treasuryAccount: Address, id: UInt64): Bool {
                    let treasury = getAccount(treasuryAccount).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow()
                        ?? panic("Could not borrow treasury reference")
                    let payout = treasury.getPayout(id: id)
                    if payout == nil { return false }
                    return payout!.isCancelled()
                }
            `,
            args: (arg, t) => [arg(FLOW_ADDRESS, t.Address), arg(id, t.UInt64)],
        }),
    ]);
    if (!record) return null;
    const approvals = Array.isArray(record.approvals)
        ? record.approvals.map(value => String(unwrap(value)))
        : [];
    const approvalTimestamps = Object.fromEntries(
        Object.entries(record.approvalTimestamps || {}).map(([address, timestamp]) => [
            address,
            String(unwrap(timestamp)),
        ])
    );
    return {
        id: String(unwrap(record.id)),
        amounts: Object.fromEntries(
            Object.entries(record.amounts || {}).map(([address, amount]) => [address, String(unwrap(amount))])
        ),
        totalAmount: String(unwrap(record.totalAmount)),
        proposer: String(unwrap(record.proposer)),
        proposedAt: String(unwrap(record.proposedAt)),
        approvals,
        approvalTimestamps,
        executed: Boolean(unwrap(executed)),
        cancelled: Boolean(unwrap(cancelled)),
    };
}

export async function getRequiredApprovals() {
    requireFlowReadConfig();
    const result = await fcl.query({
        cadence: `
            import KineticPayout from ${CONTRACT_ADDRESS}
            access(all) fun main(treasuryAccount: Address): Int {
                let treasury = getAccount(treasuryAccount).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow()
                    ?? panic("Could not borrow treasury reference")
                return treasury.getThreshold()
            }
        `,
        args: (arg, t) => [arg(FLOW_ADDRESS, t.Address)],
    });
    const threshold = Number(unwrap(result));
    if (!Number.isSafeInteger(threshold) || threshold < 1) throw new Error("Invalid Flow approval threshold");
    return threshold;
}

export async function approvePayout(payoutId) {
    requireFlowCredentials();
    const id = String(payoutId);

    if (!/^\d+$/.test(id) || BigInt(id) < 1n) {
        throw new TypeError("Payout ID must be a positive integer");
    }

    const cadence = `
        import KineticPayout from ${CONTRACT_ADDRESS}

       transaction(id: UInt64) {
    let treasury: &KineticPayout.OrgTreasury

    prepare(signer: auth(BorrowValue) &Account) {
        self.treasury = signer.storage.borrow<&KineticPayout.OrgTreasury>(
            from: /storage/OrgTreasury
        ) ?? panic("Signer does not have an OrgTreasury setup in their storage")

        self.treasury.approvePayout(id: id, signer: signer)
    }
}
    `;

    return mutateAndSeal(cadence, (arg, t) => [
        arg(id, t.UInt64),
    ]);
}
export async function executePayout(payoutId) {
    requireFlowCredentials();
    const id = String(payoutId);
    if (!/^\d+$/.test(id) || BigInt(id) < 1n) throw new TypeError("Payout ID must be a positive integer");
    const cadence = `
        import KineticPayout from ${CONTRACT_ADDRESS}
        transaction(id: UInt64) {
            let treasury: &KineticPayout.OrgTreasury
            prepare(signer: auth(BorrowValue) &Account) {
                self.treasury = signer.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury)
                    ?? panic("Signer does not have an OrgTreasury setup in their storage")
            }
            execute { self.treasury.executePayout(id: id) }
        }
    `;
    return mutateAndSeal(cadence, (arg, t) => [arg(id, t.UInt64)]);
}

/** Reject a proposal and release its reserved treasury balance on-chain. */
export async function cancelPayout(payoutId) {
    requireFlowCredentials();
    const id = String(payoutId);
    if (!/^\d+$/.test(id) || BigInt(id) < 1n) {
        throw new TypeError("Payout ID must be a positive integer");
    }
    const cadence = `
        import KineticPayout from ${CONTRACT_ADDRESS}
        transaction(id: UInt64) {
            let treasury: &KineticPayout.OrgTreasury
            prepare(signer: auth(BorrowValue) &Account) {
                self.treasury = signer.storage.borrow<&KineticPayout.OrgTreasury>(
                    from: /storage/OrgTreasury
                ) ?? panic("Signer does not have an OrgTreasury setup in their storage")
            }
            execute {
                self.treasury.cancelPayout(id: id, signer: signer)
            }
        }
    `;
    return mutateAndSeal(cadence, (arg, t) => [arg(id, t.UInt64)]);
}
