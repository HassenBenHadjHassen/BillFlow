"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ArchiveRestore, Trash2 } from "lucide-react";
import { setInvoiceTrashAction } from "@/actions/invoice.actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";

export function InvoiceTrashAction({ invoice, iconOnly = false }: {
  invoice: { id: string; invoiceNumber: string; status: string; isArchived: boolean };
  iconOnly?: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const { toast } = useToast();
  if (invoice.status !== "Draft" && invoice.status !== "Cancelled") return null;

  const restore = invoice.isArchived;
  const label = restore ? "Restore" : "Delete";
  const Icon = restore ? ArchiveRestore : Trash2;

  async function changeTrash() {
    setBusy(true);
    try {
      const result = await setInvoiceTrashAction(invoice.id, !restore);
      if (!result.success) {
        toast({ title: "Invoice could not be updated", description: result.error, type: "error" });
        return;
      }
      setConfirm(false);
      toast({ title: restore ? "Invoice restored" : "Invoice moved to Trash", type: "success" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return <>
    <Button type="button" variant={iconOnly ? "ghost" : "outline"} size={iconOnly ? "icon" : "sm"}
      className={iconOnly ? "h-8 w-8" : undefined} disabled={busy} isLoading={restore && busy}
      aria-label={`${label} invoice ${invoice.invoiceNumber}`} title={`${label} invoice`}
      onClick={() => restore ? void changeTrash() : setConfirm(true)}>
      <Icon className="h-4 w-4" aria-hidden="true" />
      {!iconOnly && label}
    </Button>
    <Dialog open={confirm} onOpenChange={(open) => { if (!busy) setConfirm(open); }}>
      <DialogHeader>
        <DialogTitle>Delete invoice {invoice.invoiceNumber}?</DialogTitle>
        <DialogDescription>You can restore this invoice from Trash on the Invoices page.</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => setConfirm(false)} disabled={busy}>Keep invoice</Button>
        <Button type="button" variant="destructive" onClick={changeTrash} isLoading={busy}>Move to Trash</Button>
      </DialogFooter>
    </Dialog>
  </>;
}
