import { z } from "zod";
import { Invoice, Order, Receipt } from "../../shared/src/documents.ts";
import type { Query } from "./types.ts";

// The facts of one document, read by the action layer itself in the transaction that acts on them.

const Facts = z.object({ invoice: Invoice, order: Order.nullable(), receipts: z.array(Receipt) });
export interface Facts {
  invoice: Invoice;
  order: Order | undefined;
  receipts: Receipt[];
}

export async function factsOf(q: Query, document: string): Promise<Facts | undefined> {
  const [row] = await q(
    `SELECT json_build_object('id',i.invoice,'supplier',i.supplier,'form',i.form,'po_id',i.po,'status',i.status,'total',i.total_paisa/100.0,
      'lines',(SELECT coalesce(json_agg(json_build_object('sku',l.sku,'quantity',l.units,'unit_price',l.price_paisa/100.0) ORDER BY l.line),'[]')
        FROM inventory.supplier_invoice_lines l WHERE (l.org_id,l.invoice)=(i.org_id,i.invoice)),
      'same_order',(SELECT coalesce(json_agg(json_build_object('id',o.invoice,'form',o.form,'total',o.total_paisa/100.0) ORDER BY o.invoice),'[]')
        FROM inventory.supplier_invoices o WHERE o.org_id=i.org_id AND o.po=i.po AND o.invoice<>i.invoice AND o.status='open')) AS invoice,
     (SELECT json_build_object('id',p.po,'supplier',p.supplier,'status',p.status,
        'lines',(SELECT coalesce(json_agg(json_build_object('sku',l.sku,'quantity',l.units,'unit_price',l.price_paisa/100.0) ORDER BY l.sku),'[]')
          FROM inventory.purchase_order_lines l WHERE (l.org_id,l.po)=(p.org_id,p.po)))
      FROM inventory.purchase_orders p WHERE (p.org_id,p.po)=(i.org_id,i.po)) AS "order",
     (SELECT coalesce(json_agg(json_build_object('id',g.delivery,'po_id',g.po,
        'lines',(SELECT coalesce(json_agg(json_build_object('sku',l.sku,'quantity_received',l.units) ORDER BY l.sku),'[]')
          FROM inventory.goods_receipt_lines l WHERE (l.org_id,l.po,l.delivery)=(g.org_id,g.po,g.delivery))) ORDER BY g.received_at,g.delivery),'[]')
      FROM inventory.goods_receipts g WHERE (g.org_id,g.po)=(i.org_id,i.po)) AS receipts
     FROM inventory.supplier_invoices i WHERE i.invoice=$1`,
    [document],
  );
  if (!row) return undefined;
  const { invoice, order, receipts } = Facts.parse(row);
  return { invoice, order: order ?? undefined, receipts };
}
