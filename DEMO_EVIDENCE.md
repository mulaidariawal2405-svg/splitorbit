# SplitOrbit testnet evidence

Run date: 15 December 2026. Network: Stellar testnet.

- Transaction hash: `d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985`
- Ledger: 6257367
- Successful: true, 3 payment operations, fee charged 300 stroops
- Memo: `SplitOrbit:9384dd3273d5d92e`
- Explorer: https://stellar.expert/explorer/testnet/tx/d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985
- Horizon: https://horizon-testnet.stellar.org/transactions/d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985

## Split

Total 7.7777777 XLM (77777777 stroops), one atomic transaction.

| Recipient | Share | Amount | Account |
| --- | --- | --- | --- |
| Creator | 5000 bps | 3.8888889 XLM | `GDHTGTU2KNTNI7LG5E5QPJ4U2CS5EOYMLLQCHDUYRDY6JYTA5VAOOPRY` |
| Editor | 3000 bps | 2.3333333 XLM | `GB6SWTRQAEC7A27SGBP4G2XCA7LW345WBOZRJNFTOHKWLSUPFFHXLGXE` |
| Producer | 2000 bps | 1.5555555 XLM | `GCMVK5SGTOUZP43MSAWLJKDIVEDRMGWHJURC4V2GUAXWRNTXZGZ5ZKTY` |

Source account: `GARQBYNFNI2ZIDTMXKKJ5D4MBFG4TXGKXUPMQ3SJB422UPGORYEUVMQG`

## Verification

`npm run verify -- d4cc31917afe93551fbc3163ea2c68cf282e42eeefa299acc17203efa00fb985`
reads the transaction back from Horizon, lists the three payments above,
confirms the total is exactly 77777777 stroops, and recomputes the receipt
memo from Horizon data alone. It matches the on-chain memo.
