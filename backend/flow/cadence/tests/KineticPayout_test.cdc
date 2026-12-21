import Test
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
}
