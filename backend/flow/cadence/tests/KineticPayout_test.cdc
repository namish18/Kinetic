import Test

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
    let script = "
        import KineticPayout from \"KineticPayout\"
        access(all) fun main(): [Address] {
            let treasury = getAccount(0xf8d6e0586b0a20c7)
                .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)
                .borrow() ?? panic(\"Treasury capability not found\")
            return treasury.getAuthorizedSigners()
        }
    "
    let result = Test.executeScript(script, [])
    Test.expect(result, Test.beSucceeded())
    return result.returnValue! as! [Address]
}

access(all) fun currentThreshold(): Int {
    let script = "
        import KineticPayout from \"KineticPayout\"
        access(all) fun main(): Int {
            let treasury = getAccount(0xf8d6e0586b0a20c7)
                .capabilities.get<&{KineticPayout.OrgTreasuryPublic}>(/public/OrgTreasuryPublic)
                .borrow() ?? panic(\"Treasury capability not found\")
            return treasury.getThreshold()
        }
    "
    let result = Test.executeScript(script, [])
    Test.expect(result, Test.beSucceeded())
    return result.returnValue! as! Int
}

access(all) fun testAdministratorCanAddAuthorizedSigner() {
    let tx = Test.Transaction(
        code: "
            import KineticPayout from \"KineticPayout\"
            transaction(signerToAdd: Address) {
                prepare(admin: auth(BorrowValue) &Account) {
                    let treasury = admin.storage.borrow<&KineticPayout.OrgTreasury>(
                        from: /storage/OrgTreasury
                    ) ?? panic(\"Treasury not found\")
                    treasury.addAuthorizedSigner(signer: signerToAdd, admin: admin)
                }
            }
        ",
        authorizers: [admin.address],
        signers: [admin],
        arguments: [nonAdmin.address]
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beSucceeded())
    Test.expect(currentSigners().contains(nonAdmin.address), Test.beTrue())
}

access(all) fun testAdministratorCanSetRequiredApprovals() {
    let tx = Test.Transaction(
        code: "
            import KineticPayout from \"KineticPayout\"
            transaction {
                prepare(admin: auth(BorrowValue) &Account) {
                    let treasury = admin.storage.borrow<&KineticPayout.OrgTreasury>(
                        from: /storage/OrgTreasury
                    ) ?? panic(\"Treasury not found\")
                    treasury.setRequiredApprovals(count: 2, admin: admin)
                }
            }
        ",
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
        code: "
            import KineticPayout from \"KineticPayout\"
            transaction(signerToAdd: Address) {
                prepare(owner: auth(BorrowValue) &Account, caller: auth(BorrowValue) &Account) {
                    let treasury = owner.storage.borrow<&KineticPayout.OrgTreasury>(
                        from: /storage/OrgTreasury
                    ) ?? panic(\"Treasury not found\")
                    treasury.addAuthorizedSigner(signer: signerToAdd, admin: caller)
                }
            }
        ",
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
        code: "
            import KineticPayout from \"KineticPayout\"
            transaction {
                prepare(owner: auth(BorrowValue) &Account, caller: auth(BorrowValue) &Account) {
                    let treasury = owner.storage.borrow<&KineticPayout.OrgTreasury>(
                        from: /storage/OrgTreasury
                    ) ?? panic(\"Treasury not found\")
                    treasury.setRequiredApprovals(count: 99, admin: caller)
                }
            }
        ",
        authorizers: [admin.address, nonAdmin.address],
        signers: [admin, nonAdmin],
        arguments: []
    )
    let result = Test.executeTransaction(tx)
    Test.expect(result, Test.beFailed())

    Test.assertEqual(thresholdBefore, currentThreshold())
}
