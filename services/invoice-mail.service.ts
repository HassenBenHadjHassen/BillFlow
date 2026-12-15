import nodemailer from "nodemailer";
import { z } from "zod";

const smtpSchema = z.object({
  host: z.string().trim().min(1),
  port: z.coerce.number().int().min(1).max(65535),
  from: z.string().email(),
  user: z.string().min(1).optional(),
  password: z.string().min(1).optional(),
}).refine(({ user, password }) => Boolean(user) === Boolean(password));

export function getInvoiceMailer() {
  const parsed = smtpSchema.safeParse({
    host: process.env.BILLFLOW_SMTP_HOST,
    port: process.env.BILLFLOW_SMTP_PORT || "587",
    from: process.env.BILLFLOW_SMTP_FROM,
    user: process.env.BILLFLOW_SMTP_USER || undefined,
    password: process.env.BILLFLOW_SMTP_PASSWORD || undefined,
  });
  if (!parsed.success) return null;

  const { host, port, from, user, password } = parsed.data;
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port !== 465,
    ...(user && password && { auth: { user, pass: password } }),
    disableFileAccess: true, disableUrlAccess: true, maxRecipients: 1,
    connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 25_000,
  });

  return async (invoice: {
    number: string; recipient: string; senderName: string; subject: string; text: string;
    pdf: Uint8Array; messageKey: string;
  }) => {
    const number = invoice.number.replace(/[\r\n]/g, " ");
    const message = await transport.sendMail({
      from: { name: invoice.senderName, address: from },
      to: { name: "", address: invoice.recipient },
      subject: invoice.subject,
      text: invoice.text,
      attachments: [{ filename: `${number.replace(/[^\p{L}\p{N}_.-]/gu, "_")}.pdf`, content: Buffer.from(invoice.pdf), contentType: "application/pdf" }],
      messageId: `<billflow-${invoice.messageKey}@${from.split("@")[1]}>`,
    });
    if (!Array.isArray(message.accepted) || !message.accepted.some((address) => typeof address === "string" && address.toLowerCase() === invoice.recipient.toLowerCase())) {
      const error = new Error("SMTP did not accept the invoice recipient.");
      throw Object.assign(error, { code: "EENVELOPE" });
    }
  };
}
