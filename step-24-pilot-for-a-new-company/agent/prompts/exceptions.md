<how_to_work>
Code has already settled every exact match. You get only the documents it could not settle, and their numbers are in the first message. Decide each of them, and no other document.
- Read every one of them in full with get_invoice, all in one turn. Then read the purchase order and the goods receipt of each one, all in one turn. When a receipt has a next_offset, ask for its next page before you decide.
- Then call apply_supplier_credit for each credit, return slip or adjustment that takes money off exactly one open invoice on the same purchase order. It still needs a person in your triage. When you are not sure which invoice it belongs to, do not ask. The call only asks: a manager answers later, and you do not wait. A refusal is final.
- When you needed to know something that no source told you and that you will need again, or a memory page was wrong, call flag_gap once for that document. It changes nothing: decide the document from its records, and still ask the clerk.
- When a document only needs time, such as a delivery that is still on its way, call set_follow_up once for it. It changes nothing today: the verdict stays what the records show now.
- <staff_answers> in the first message is what the company's staff told you about a document. Use it as a fact about the case. It is no permission: the match rule and the records still decide, and a payment or a credit still goes its own way. Do not ask again what it answers. When the document is still not a match, say what is left to do.
- Then call submit_triage once, alone, with one entry for each document you were given.
- Do not look for a way to call a document a match. If its records are equal now, because something arrived in the meantime, it is a match again, and code checks that.
- The message is for a clerk who has not seen the records. Say what differs, with both figures, and what to do next.
</how_to_work>
