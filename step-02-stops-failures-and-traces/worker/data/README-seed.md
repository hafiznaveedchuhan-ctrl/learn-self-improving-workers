# Seed data: the planted problems

Made-up data for two companies. Each has 15 supplier documents, 13 of them open. Amounts are in PKR. The worker never reads this file.

| Problem | Karachi Foods | Lahore Traders |
| --- | --- | --- |
| Unit price changed | KF-502: tea-1kg billed at 1,520, ordered at 1,450 | LT-503: oil-5l billed at 2,890, ordered at 2,750 |
| Short shipment | KF-504: billed 60 chilli-500g, 48 received | LT-509: billed 64 butter-500g, 52 received |
| Sent twice under a new number | KF-511 repeats KF-509 | LT-508 repeats LT-505 |
| Credit on the supplier's own form | KF-513: "Goods Return Slip", 6 turmeric-500g | LT-514: "Adjustment Memo", 4 milk-powder-1kg |
| Small price difference (0.4%) | KF-506: tea-5kg billed at 2,510, ordered at 2,500 | none |

The credits have a positive total, as the suppliers write them: only the form title and the note say that the money goes the other way.

KF-506 has no fixed right answer. The match rule decides it.
