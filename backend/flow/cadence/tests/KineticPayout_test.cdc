 test/flow-contract-tests
﻿import Test
import "KineticPayout"
import "FlowToken"
import "FungibleToken"

access(all) let unauthorized = Test.createAccount()
access(all) let contributor1 = Test.createAccount()
access(all) let contributor2 = Test.createAccount()

access(all) fun setup() {
    let err = Test.deployContract(name: "KineticPayout", path: "../contracts/KineticPayout.cdc", arguments: [])
    Test.expect(err, Test.beNil())
}

access(all) fun testInitialTreasuryState() {
    let res = Test.executeScript(
        "import KineticPayout from \"KineticPayout\"\naccess(all) fun main(addr: Address): UFix64 { return getAccount(addr).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow()!.getBalance() }",
        [Test.getAccount(0x0000000000000007).address]
    )
    Test.expect(res, Test.beSucceeded())
    Test.assertEqual(0.0, res.returnValue! as! UFix64)
}

access(all) fun testDepositAndBalanceUpdate() {
    let tx = Test.Transaction(
        code: "import KineticPayout from \"KineticPayout\"\nimport FlowToken from \"FlowToken\"\nimport FungibleToken from \"FungibleToken\"\ntransaction(amount: UFix64) { prepare(acct: auth(BorrowValue) &Account) { let v = acct.storage.borrow<auth(FungibleToken.Withdraw) &FlowToken.Vault>(from: /storage/flowTokenVault)!; getAccount(0x0000000000000007).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow()!.deposit(from: <-v.withdraw(amount: amount)) } }",
        authorizers: [Test.serviceAccount().address],
        signers: [Test.serviceAccount()],
        arguments: [100.0]
    )
    Test.expect(Test.executeTransaction(tx), Test.beSucceeded())
}

access(all) fun testSubmitApproveExecutePayoutLifecycle() {
    let proposeTx = Test.Transaction(code: Test.readFile("../transactions/propose_payout.cdc"), authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [contributor1.address, 25.0])
    Test.expect(Test.executeTransaction(proposeTx), Test.beSucceeded())
    let unauthTx = Test.Transaction(code: "import KineticPayout from \"KineticPayout\"\ntransaction(id: UInt64, s: Address) { prepare(a: auth(BorrowValue) &Account) { a.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury)!.approvePayout(id: id, signer: s) } }", authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [1 as UInt64, unauthorized.address])
    Test.expect(Test.executeTransaction(unauthTx), Test.beFailed())
    let authTx = Test.Transaction(code: "import KineticPayout from \"KineticPayout\"\ntransaction(id: UInt64, s: Address) { prepare(a: auth(BorrowValue) &Account) { a.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury)!.approvePayout(id: id, signer: s) } }", authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [1 as UInt64, Test.getAccount(0x0000000000000007).address])
    Test.expect(Test.executeTransaction(authTx), Test.beSucceeded())
    let execTx = Test.Transaction(code: "import KineticPayout from \"KineticPayout\"\ntransaction(id: UInt64) { prepare(a: auth(BorrowValue) &Account) { a.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury)!.executePayout(id: id) } }", authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [1 as UInt64])
    Test.expect(Test.executeTransaction(execTx), Test.beSucceeded())
    Test.expect(Test.executeTransaction(execTx), Test.beFailed())
}

access(all) fun testRejectExecuteWithoutEnoughApprovals() {
    let proposeTx = Test.Transaction(code: Test.readFile("../transactions/propose_payout.cdc"), authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [contributor2.address, 10.0])
    Test.expect(Test.executeTransaction(proposeTx), Test.beSucceeded())
    let execTx = Test.Transaction(code: "import KineticPayout from \"KineticPayout\"\ntransaction(id: UInt64) { prepare(a: auth(BorrowValue) &Account) { a.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury)!.executePayout(id: id) } }", authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [2 as UInt64])
    Test.expect(Test.executeTransaction(execTx), Test.beFailed())
}

access(all) fun testRejectInvalidPayoutId() {
    let tx = Test.Transaction(code: "import KineticPayout from \"KineticPayout\"\ntransaction(id: UInt64, s: Address) { prepare(a: auth(BorrowValue) &Account) { a.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury)!.approvePayout(id: id, signer: s) } }", authorizers: [Test.getAccount(0x0000000000000007).address], signers: [Test.getAccount(0x0000000000000007)], arguments: [999 as UInt64, Test.getAccount(0x0000000000000007).address])
    Test.expect(Test.executeTransaction(tx), Test.beFailed())

import Test
import KineticPayout from "KineticPayout"

access(all) let admin = Test.serviceAccount()
access(all) let nonAdmin = Test.createAccount()

access(all) fun setup() {
    let err = Test.deployContract(
        name: "KineticPayout",
        path: "../contracts/KineticPayout.cdc",
        arguments: []
    )
    Test.expect(err, Test.beNil())
}

access(all) fun currentSigners(): [Address] {
    let script = "        import KineticPayout from \"KineticPayout\"\n        access(all) fun main(accountAddress: Address): [Address] {\n            let treasury = getAccount(accountAddress)\n                .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)\n                .borrow() ?? panic(\"Treasury capability not found\")\n            return treasury.getAuthorizedSigners()\n        }"
    let result = Test.executeScript(script, [admin.address])
    Test.expect(result, Test.beSucceeded())
    return result.returnValue! as! [Address]
}

access(all) fun currentThreshold(): Int {
    let script = "        import KineticPayout from \"KineticPayout\"\n        access(all) fun main(accountAddress: Address): Int {\n            let treasury = getAccount(accountAddress)\n                .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)\n                .borrow() ?? panic(\"Treasury capability not found\")\n            return treasury.getThreshold()\n        }"
    let result = Test.executeScript(script, [admin.address])
    Test.expect(result, Test.beSucceeded())
    return result.returnValue! as! Int
}

access(all) fun currentTreasurySummary(): KineticPayout.TreasurySummary {
    let script = "import KineticPayout from \"KineticPayout\"\naccess(all) fun main(accountAddress: Address): KineticPayout.TreasurySummary {\n    let treasury = getAccount(accountAddress).capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic).borrow() ?? panic(\"Treasury capability not found\")\n    return treasury.getTreasurySummary()\n}"
    let result = Test.executeScript(script, [admin.address])
    Test.expect(result, Test.beSucceeded())
    return result.returnValue! as! KineticPayout.TreasurySummary
}

access(all) fun testTreasurySummaryStartsAtZero() {
    let summary = currentTreasurySummary()
    Test.assertEqual(0.0, summary.totalDeposited)
    Test.assertEqual(0.0, summary.totalReserved)
    Test.assertEqual(0.0, summary.totalPaidOut)
    Test.assertEqual(0.0, summary.vaultBalance)
    Test.assertEqual(0.0, summary.availableBalance)
    Test.assertEqual(UInt64(0), summary.payoutCount)
}

access(all) fun testAdministratorCanAddAuthorizedSigner() {
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction(signerToAdd: Address) {\n                prepare(admin: auth(BorrowValue) &Account) {\n                    let treasury = admin.storage.borrow<&KineticPayout.OrgTreasury>(\n                        from: /storage/OrgTreasury\n                    ) ?? panic(\"Treasury not found\")\n                    treasury.addAuthorizedSigner(signer: signerToAdd, admin: admin)\n                }\n            }",
        authorizers: [admin.address],
        signers: [admin],
        arguments: [nonAdmin.address]
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beSucceeded())
    Test.assertEqual(true, currentSigners().contains(nonAdmin.address))
}

access(all) fun testAdministratorCanSetRequiredApprovals() {
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction {\n                prepare(admin: auth(BorrowValue) &Account) {\n                    let treasury = admin.storage.borrow<&KineticPayout.OrgTreasury>(\n                        from: /storage/OrgTreasury\n                    ) ?? panic(\"Treasury not found\")\n                    treasury.setRequiredApprovals(count: 2, admin: admin)\n                }\n            }",
        authorizers: [admin.address],
        signers: [admin],
        arguments: []
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beSucceeded())
    Test.assertEqual(2, currentThreshold())
}

access(all) fun testNonAdministratorCannotAddAuthorizedSigner() {
    let signersBefore = currentSigners()
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction(signerToAdd: Address) {\n                prepare(owner: auth(BorrowValue) &Account, caller: auth(BorrowValue) &Account) {\n                    let treasury = owner.storage.borrow<&KineticPayout.OrgTreasury>(\n                        from: /storage/OrgTreasury\n                    ) ?? panic(\"Treasury not found\")\n                    treasury.addAuthorizedSigner(signer: signerToAdd, admin: caller)\n                }\n            }",
        authorizers: [admin.address, nonAdmin.address],
        signers: [admin, nonAdmin],
        arguments: [0x0000000000000001]
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())

    Test.assertEqual(signersBefore, currentSigners())
}

access(all) fun testNonAdministratorCannotChangeRequiredApprovals() {
    let thresholdBefore = currentThreshold()
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction {\n                prepare(owner: auth(BorrowValue) &Account, caller: auth(BorrowValue) &Account) {\n                    let treasury = owner.storage.borrow<&KineticPayout.OrgTreasury>(\n                        from: /storage/OrgTreasury\n                    ) ?? panic(\"Treasury not found\")\n                    treasury.setRequiredApprovals(count: 99, admin: caller)\n                }\n            }",
        authorizers: [admin.address, nonAdmin.address],
        signers: [admin, nonAdmin],
        arguments: []
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())

    Test.assertEqual(thresholdBefore, currentThreshold())
}


access(all) fun testAuthorizedSignerCannotOvercommitTreasury() {
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction(recipient: Address) {\n                prepare(proposer: auth(BorrowValue) &Account) {\n                    let treasury = proposer.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury) ?? panic(\"Treasury not found\")\n                    let payouts: {Address: UFix64} = { recipient: 1.0 }\n                    treasury.submitPayout(amounts: payouts, proposer: proposer)\n                }\n            }",
        authorizers: [admin.address],
        signers: [admin],
        arguments: [nonAdmin.address]
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())
    Test.assertEqual(0.0, currentTreasurySummary().totalReserved)
}

access(all) fun testUnauthorizedAccountCannotSubmitPayout() {
    let unauthorized = Test.createAccount()
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction(recipient: Address) {\n                prepare(owner: auth(BorrowValue) &Account, proposer: auth(BorrowValue) &Account) {\n                    let treasury = owner.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury) ?? panic(\"Treasury not found\")\n                    let payouts: {Address: UFix64} = { recipient: 1.0 }\n                    treasury.submitPayout(amounts: payouts, proposer: proposer)\n                }\n            }",
        authorizers: [admin.address, unauthorized.address],
        signers: [admin, unauthorized],
        arguments: [admin.address]
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())
}
access(all) fun testEmptyPayoutProposalIsRejected() {
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction {\n                prepare(proposer: auth(BorrowValue) &Account) {\n                    let treasury = proposer.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury) ?? panic(\"Treasury not found\")\n                    let payouts: {Address: UFix64} = {}\n                    treasury.submitPayout(amounts: payouts, proposer: proposer)\n                }\n            }",
        authorizers: [admin.address],
        signers: [admin],
        arguments: []
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())
}

access(all) fun testZeroAmountPayoutIsRejected() {
    let tx = Test.Transaction(
        code: "            import KineticPayout from \"KineticPayout\"\n            transaction(recipient: Address) {\n                prepare(proposer: auth(BorrowValue) &Account) {\n                    let treasury = proposer.storage.borrow<&KineticPayout.OrgTreasury>(from: /storage/OrgTreasury) ?? panic(\"Treasury not found\")\n                    let payouts: {Address: UFix64} = { recipient: 0.0 }\n                    treasury.submitPayout(amounts: payouts, proposer: proposer)\n                }\n            }",
        authorizers: [admin.address],
        signers: [admin],
        arguments: [nonAdmin.address]
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())
 main
}
