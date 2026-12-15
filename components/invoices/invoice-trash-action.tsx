"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArchiveRestore, Trash2 } from "lucide-react";
import { bulkDeleteInvoicesAction, previewBulkInvoiceDeletionAction, previewInvoiceDeletionAction, setInvoiceTrashAction } from "@/actions/invoice.actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/components/ui/toast";

export function InvoiceTrashAction({ invoice, iconOnly = false }: {
  invoice: { id: string; invoiceNumber: string; status: string; isArchived: boolean };
  iconOnly?: boolean;
}) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewInvoiceDeletionAction>> | null>(null);
  const [restoreReference, setRestoreReference] = useState("");
  const router = useRouter();
  const { toast } = useToast();
  if (invoice.status !== "Draft" && invoice.status !== "Cancelled") return null;

  const restore = invoice.isArchived;
  const label = restore ? "Restore" : "Delete";
  const Icon = restore ? ArchiveRestore : Trash2;

  async function openDeletion() {
    setPreview(null);
    setConfirm(true);
    try { setPreview(await previewInvoiceDeletionAction(invoice.id)); }
    catch { setPreview({ success: false, error: "The deletion preview is unavailable. Try again." }); }
  }

  async function changeTrash() {
    setBusy(true);
    try {
      const approval = preview?.success ? { previewToken: preview.previewToken,
        cancelUnpaidRequests: preview.invoice.cancelPaymentRequest } : undefined;
      const result = await setInvoiceTrashAction(invoice.id, !restore, approval, restore ? restoreReference.trim() || undefined : undefined);
      if (!result.success) {
        toast({ title: "Invoice could not be updated", description: result.error, type: "error" });
        if (!restore) await openDeletion();
        return;
      }
      setConfirm(false);
      toast({ title: restore ? "Invoice restored" : "Invoice moved to Trash", type: "success" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const deletion = preview?.success ? preview.invoice : null;
  const cancelRequest = deletion?.cancelPaymentRequest;
  const request = deletion?.paymentRequest;

  return <>
    <Button type="button" variant={iconOnly ? "ghost" : "outline"} size={iconOnly ? "icon" : "sm"}
      className={iconOnly ? "h-8 w-8" : undefined} disabled={busy} isLoading={restore && busy}
      aria-label={`${label} invoice ${invoice.invoiceNumber}`} title={`${label} invoice`}
      onClick={() => {
        if (restore) {
          setRestoreReference("");
          if (invoice.status === "Draft") setConfirm(true);
          else void changeTrash();
        } else void openDeletion();
      }}>
      <Icon className="h-4 w-4" aria-hidden="true" />
      {!iconOnly && label}
    </Button>
    <Dialog open={confirm} onOpenChange={(open) => { if (!busy) setConfirm(open); }}>
      <DialogHeader>
        <DialogTitle>{restore ? "Restore draft invoice" : invoice.status === "Draft" ? "Delete this draft invoice?" : "Delete this invoice?"}</DialogTitle>
        <DialogDescription>{restore ? "Keep the original draft reference or enter a new one if it’s already in use." : !preview ? "Checking for linked payment requests…" :
          !preview.success ? preview.error : deletion?.blocker ?? (cancelRequest
            ? `This invoice has an unpaid payment request. The payment request will be cancelled and the ${invoice.status === "Draft" ? "draft " : ""}invoice moved to Trash.`
            : "You can restore this invoice from Trash on the Invoices page.")}</DialogDescription>
      </DialogHeader>
      {restore && <label className="bf-field">Draft reference
        <input className="bf-input" maxLength={100} placeholder={invoice.invoiceNumber} value={restoreReference}
          onChange={(event) => setRestoreReference(event.target.value)} />
      </label>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => setConfirm(false)} disabled={busy}>{restore ? "Cancel" : "Keep invoice"}</Button>
        {restore && <Button type="button" onClick={changeTrash} isLoading={busy}>Restore draft</Button>}
        {deletion?.blocker && request && <Link className="bf-button-primary" onClick={() => setConfirm(false)}
          href={`/invoices/${invoice.id}#payment-request-${request.id}`}>Review payment request</Link>}
        {deletion && !deletion.blocker && <Button type="button" variant="destructive" onClick={changeTrash} isLoading={busy}>
          {cancelRequest ? "Cancel request and delete invoice" : "Move to Trash"}
        </Button>}
      </DialogFooter>
    </Dialog>
  </>;
}

export function BulkInvoiceTrashAction({ status }: { status: "ALL" | "Draft" | "Cancelled" }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewBulkInvoiceDeletionAction>> | null>(null);
  const router = useRouter();
  const { toast } = useToast();
  const statuses = status === "ALL" ? ["Draft", "Cancelled"] : [status];
  const eligible = preview?.success ? preview.invoices.filter(({ blocker }) => !blocker) : [];
  const cancelRequests = eligible.some(({ cancelPaymentRequest }) => cancelPaymentRequest);
  const scope = status === "ALL" ? "All drafts and cancelled invoices" : status === "Draft" ? "All drafts" : "All cancelled invoices";

  async function review() {
    setOpen(true);
    setPreview(null);
    try { setPreview(await previewBulkInvoiceDeletionAction(statuses)); }
    catch { setPreview({ success: false, error: "The deletion preview is unavailable. Try again." }); }
  }

  async function move() {
    if (!preview?.success) return;
    setBusy(true);
    try {
      const result = await bulkDeleteInvoicesAction(statuses, preview.previewToken, cancelRequests, true);
      if (!result.success) {
        toast({ title: "Invoices could not be updated", description: result.error, type: "error" });
        await review();
        return;
      }
      setOpen(false);
      toast({ title: `${result.count} invoices moved to Trash`, type: "success" });
      router.refresh();
    } finally { setBusy(false); }
  }

  return <>
    <Button type="button" variant="outline" size="sm" onClick={review}>Bulk delete</Button>
    <Dialog open={open} onOpenChange={(value) => { if (!busy) setOpen(value); }}>
      <DialogHeader>
        <DialogTitle>Review bulk deletion</DialogTitle>
        <DialogDescription>{scope}. {eligible.length} eligible for Trash.</DialogDescription>
      </DialogHeader>
      {!preview && <p role="status">Checking invoices and payment requests…</p>}
      {preview && !preview.success && <p role="alert">{preview.error}</p>}
      {preview?.success && <ul className="space-y-3 text-sm">
        {preview.invoices.map((invoice) => <li key={invoice.id}>
          <Link className="bf-link" href={`/invoices/${invoice.id}${invoice.paymentRequest ? `#payment-request-${invoice.paymentRequest.id}` : ""}`}>
            {invoice.invoiceNumber}
          </Link> · {invoice.clientName}
          {invoice.blocker && <p>{invoice.blocker}</p>}
          {invoice.cancelPaymentRequest && <p>Unpaid request {invoice.paymentRequest?.reference} will be cancelled.</p>}
        </li>)}
      </ul>}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={busy}>Keep invoices</Button>
        <Button type="button" variant="destructive" onClick={move} disabled={!eligible.length} isLoading={busy}>
          {cancelRequests ? "Cancel requests and delete invoices" : "Move eligible invoices to Trash"}
        </Button>
      </DialogFooter>
    </Dialog>
  </>;
}
