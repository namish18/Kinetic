import "FungibleToken"
import "FlowToken"

access(all) contract KineticPayout {

    access(all) event DepositReceived(amount: UFix64)
    access(all) event PayoutProposed(id: UInt64, totalAmount: UFix64)
    access(all) event PayoutApproved(id: UInt64, signer: Address)
    access(all) event PayoutRejected(id: UInt64, signer: Address)
    access(all) event PayoutExecuted(id: UInt64)

    access(all) struct TreasurySummary {
        access(all) let totalDeposited: UFix64
        access(all) let totalReserved: UFix64
        access(all) let totalPaidOut: UFix64
        access(all) let vaultBalance: UFix64
        access(all) let availableBalance: UFix64
        access(all) let payoutCount: UInt64

        init(
            totalDeposited: UFix64,
            totalReserved: UFix64,
            totalPaidOut: UFix64,
            vaultBalance: UFix64,
            availableBalance: UFix64,
            payoutCount: UInt64
        ) {
            self.totalDeposited = totalDeposited
            self.totalReserved = totalReserved
            self.totalPaidOut = totalPaidOut
            self.vaultBalance = vaultBalance
            self.availableBalance = availableBalance
            self.payoutCount = payoutCount
        }
    }

    access(all) struct PayoutRecord {
        access(all) let id: UInt64
        access(all) let amounts: {Address: UFix64}
        access(all) let totalAmount: UFix64
        access(all) let proposer: Address
        access(all) let proposedAt: UFix64
        access(all) var approvals: [Address]
        access(all) var approvalTimestamps: {Address: UFix64}
        access(contract) var executed: Bool
        access(contract) var cancelled: Bool

        init(id: UInt64, amounts: {Address: UFix64}, proposer: Address) {
            self.id = id
            self.amounts = amounts
            var total: UFix64 = 0.0
            for addr in amounts.keys {
                total = total + amounts[addr]!
            }
            self.totalAmount = total
            self.proposer = proposer
            self.proposedAt = getCurrentBlock().timestamp
            self.approvals = []
            self.approvalTimestamps = {}
            self.executed = false
            self.cancelled = false
        }

        access(contract) fun setExecuted() {
            self.executed = true
        }

        access(contract) fun setCancelled() {
            self.cancelled = true
        }

        access(all) view fun isExecuted(): Bool {
            return self.executed
        }

        access(all) view fun isCancelled(): Bool {
            return self.cancelled
        }
    }

    access(all) resource interface OrgTreasuryPublic {
        access(all) view fun getBalance(): UFix64
        access(all) view fun getTreasurySummary(): KineticPayout.TreasurySummary
        access(all) view fun getPayoutIds(): [UInt64]
        access(all) fun deposit(from: @{FungibleToken.Vault})
        access(all) view fun getAuthorizedSigners(): [Address]
        access(all) view fun getPayout(id: UInt64): KineticPayout.PayoutRecord?
        access(all) view fun getThreshold(): Int
    }

    access(all) resource OrgTreasury: OrgTreasuryPublic {
        access(all) var vault: @{FungibleToken.Vault}
        access(all) var payouts: {UInt64: PayoutRecord}
        access(all) var nextPayoutId: UInt64
        access(all) var authorizedSigners: [Address]
        access(all) var requiredApprovals: Int
        access(all) var totalDeposited: UFix64
        access(all) var totalReserved: UFix64
        access(all) var totalPaidOut: UFix64
        access(contract) let administrator: Address

        init(administrator: Address, signers: [Address]) {
            self.administrator = administrator
            self.vault <- FlowToken.createEmptyVault(vaultType: Type<@FlowToken.Vault>())
            self.payouts = {}
            self.nextPayoutId = 1
            self.authorizedSigners = signers
            self.requiredApprovals = 1
            self.totalDeposited = 0.0
            self.totalReserved = 0.0
            self.totalPaidOut = 0.0
        }

        access(all) fun deposit(from: @{FungibleToken.Vault}) {
            let amount = from.balance
            self.vault.deposit(from: <-from)
            self.totalDeposited = self.totalDeposited + amount
            emit DepositReceived(amount: amount)
        }

        access(all) fun addAuthorizedSigner(
            signer: Address,
            admin: auth(BorrowValue) &Account
        ) {
            pre {
                admin.address == self.administrator:
                    "Unauthorized: only the treasury administrator can add signers"
            }

            if !self.authorizedSigners.contains(signer) {
                self.authorizedSigners.append(signer)
            }
        }

        access(all) fun setRequiredApprovals(
            count: Int,
            admin: auth(BorrowValue) &Account
        ) {
            pre {
                admin.address == self.administrator:
                    "Unauthorized: only the treasury administrator can change approval requirements"
                count > 0:
                    "Required approvals must be greater than zero"
            }

            self.requiredApprovals = count
        }

        access(all) view fun getBalance(): UFix64 {
            return self.vault.balance
        }

        access(all) view fun getTreasurySummary(): KineticPayout.TreasurySummary {
            return TreasurySummary(
                totalDeposited: self.totalDeposited,
                totalReserved: self.totalReserved,
                totalPaidOut: self.totalPaidOut,
                vaultBalance: self.vault.balance,
                availableBalance: self.vault.balance - self.totalReserved,
                payoutCount: self.nextPayoutId - 1
            )
        }

        access(all) view fun getPayoutIds(): [UInt64] {
            return self.payouts.keys
        }

        access(all) view fun getAuthorizedSigners(): [Address] {
            return self.authorizedSigners
        }

        access(all) view fun getPayout(id: UInt64): KineticPayout.PayoutRecord? {
            return self.payouts[id]
        }

        access(all) view fun getThreshold(): Int {
            return self.requiredApprovals
        }

        access(all) fun submitPayout(
            amounts: {Address: UFix64},
            proposer: auth(BorrowValue) &Account
        ): UInt64 {
            pre {
                self.authorizedSigners.contains(proposer.address):
                    "Unauthorized: proposer is not an authorized treasury signer"
                amounts.length > 0:
                    "Payout proposal must contain at least one recipient"
            }

            var totalAmount: UFix64 = 0.0
            for address in amounts.keys {
                let amount = amounts[address]!
                if amount <= 0.0 {
                    panic("Payout amounts must be greater than zero")
                }
                totalAmount = totalAmount + amount
            }

            if self.vault.balance < self.totalReserved + totalAmount {
                panic("Insufficient available treasury balance")
            }

            let record = PayoutRecord(
                id: self.nextPayoutId,
                amounts: amounts,
                proposer: proposer.address
            )
            self.payouts[self.nextPayoutId] = record
            self.totalReserved = self.totalReserved + totalAmount
            emit PayoutProposed(id: self.nextPayoutId, totalAmount: record.totalAmount)
            self.nextPayoutId = self.nextPayoutId + 1
            return record.id
        }

        access(all) fun approvePayout(
            id: UInt64,
            signer: auth(BorrowValue) &Account
        ) {
            pre {
                self.payouts[id] != nil: "Payout ID not found"
                self.payouts[id]?.isExecuted() == false: "Already executed"
                self.payouts[id]?.isCancelled() == false: "Payout was rejected"
                (self.payouts[id]?.approvals?.length ?? 0) < self.requiredApprovals: "Approval threshold already reached"
                self.authorizedSigners.contains(signer.address): "Not an authorized signer"
            }

            let signerAddress = signer.address
            let record = self.payouts[id]!

            if !record.approvals.contains(signerAddress) {
                record.approvals.append(signerAddress)
                record.approvalTimestamps[signerAddress] = getCurrentBlock().timestamp
                self.payouts[id] = record
                emit PayoutApproved(id: id, signer: signerAddress)
            }
        }

        access(all) fun cancelPayout(
            id: UInt64,
            signer: auth(BorrowValue) &Account
        ) {
            pre {
                self.payouts[id] != nil: "Payout ID not found"
                self.payouts[id]?.isExecuted() == false: "Executed payouts cannot be rejected"
                self.payouts[id]?.isCancelled() == false: "Payout was already rejected"
            }

            let record = self.payouts[id]!
            if signer.address != record.proposer && signer.address != self.administrator {
                panic("Only the proposer or treasury administrator can reject this payout")
            }

            record.setCancelled()
            self.payouts[id] = record
            self.totalReserved = self.totalReserved - record.totalAmount
            emit PayoutRejected(id: id, signer: signer.address)
        }

        access(all) fun executePayout(id: UInt64) {
            pre {
                self.payouts[id] != nil: "Payout ID not found"
                self.payouts[id]?.isExecuted() == false: "Already executed"
                self.payouts[id]?.isCancelled() == false: "Payout was rejected"
                (self.payouts[id]?.approvals?.length ?? 0) >= self.requiredApprovals: "Not enough approvals"
                self.totalReserved >= (self.payouts[id]?.totalAmount ?? 0.0): "Payout reservation is missing"
                self.vault.balance >= (self.payouts[id]?.totalAmount ?? 0.0): "Insufficient balance"
            }

            let record = self.payouts[id]!
            for address in record.amounts.keys {
                let amount = record.amounts[address]!
                let receiver = getAccount(address).capabilities.get<&{FungibleToken.Receiver}>(/public/flowTokenReceiver)
                    .borrow()
                    ?? panic("Could not borrow receiver capability for address")

                let payment <- self.vault.withdraw(amount: amount)
                receiver.deposit(from: <-payment)
            }

            let updatedRecord = self.payouts[id]!
            updatedRecord.setExecuted()
            self.payouts[id] = updatedRecord
            self.totalReserved = self.totalReserved - record.totalAmount
            self.totalPaidOut = self.totalPaidOut + record.totalAmount

            emit PayoutExecuted(id: id)
        }
    }

    init() {
        let signers: [Address] = [self.account.address]
        let treasury <- create OrgTreasury(
            administrator: self.account.address,
            signers: signers
        )

        self.account.storage.save(<-treasury, to: /storage/OrgTreasury)

        let cap = self.account.capabilities.storage.issue<&{OrgTreasuryPublic}>(/storage/OrgTreasury)
        self.account.capabilities.publish(cap, at: /public/OrgTreasuryPublic)
    }
}