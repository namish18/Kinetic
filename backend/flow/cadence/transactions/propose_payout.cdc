import KineticPayout from "../contracts/KineticPayout.cdc"

transaction(contributorArg: Address, amountArg: UFix64) {
    prepare(signer: auth(BorrowValue) &Account) {
        let treasury = signer.storage.borrow<&KineticPayout.OrgTreasury>(
            from: /storage/OrgTreasury
        ) ?? panic("Signer does not have an OrgTreasury")

        let payouts: {Address: UFix64} = {
            contributorArg: amountArg
        }

        let id = treasury.submitPayout(amounts: payouts, proposer: signer)
        log("Payout proposed with ID: ".concat(id.toString()))
    }
}
