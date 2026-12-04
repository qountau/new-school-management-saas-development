import { notFound } from "next/navigation";
import { StatusPoller } from "@/components/payments/StatusPoller";
import { publicOrder } from "@/dal/payments";
import { getLang } from "@/lib/context";
import { formatDate, formatMoney } from "@/lib/format";
import { makePaymentsT } from "@/lib/i18n/payments";
import { BRAND } from "@/lib/brand";

export const metadata = { title: "School fee payment", robots: { index: false, follow: false } };

const TONES: Record<string, string> = {
  paid: "badge-success", pending: "badge-warning", processing: "badge-warning",
  failed: "badge-danger", cancelled: "badge-danger", expired: "badge-danger",
  refunded: "badge-warning",
};

/**
 * Public payment page. The unguessable token in the URL is the capability:
 * no session, no school context, and only masked student data is shown.
 * Parents open it on their phones from an SMS or WhatsApp link.
 */
export default async function PublicPayPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const lang = await getLang();
  const t = makePaymentsT(lang);
  const order = await publicOrder(token);
  if (!order) notFound();

  const open = order.status === "pending" || order.status === "processing";
  const statusLabel =
    order.status === "paid" ? t("ppay.paid") :
    order.status === "processing" ? t("ppay.processing") :
    order.status === "pending" ? t("ppay.pending") :
    order.status === "failed" ? t("ppay.failed") :
    order.status === "cancelled" ? t("ppay.cancelled") :
    order.status === "expired" ? t("ppay.expired") :
    order.status === "refunded" ? t("ppay.refunded") : t("ppay.pending");

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center px-4 py-10">
      <div className="panel p-6 sm:p-8">
        <p className="text-[13px] font-semibold uppercase tracking-wide text-muted">{BRAND.name}</p>
        <h1 className="mt-1 text-2xl font-bold">{t("ppay.title")}</h1>
        <p className="mt-1 text-[15px] text-muted">{order.school_name}</p>

        <dl className="mt-6 grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
          <div>
            <dt className="text-[12px] font-medium text-muted">{t("ppay.for")}</dt>
            <dd className="font-medium">{order.student_name}</dd>
          </div>
          {order.invoice_number && (
            <div>
              <dt className="text-[12px] font-medium text-muted">{t("ppay.invoiceNo")}</dt>
              <dd className="font-medium">{order.invoice_number}</dd>
            </div>
          )}
          <div>
            <dt className="text-[12px] font-medium text-muted">{t("ppay.orderNo")}</dt>
            <dd className="font-mono text-[13px] font-medium">{order.order_id}</dd>
          </div>
          <div>
            <dt className="text-[12px] font-medium text-muted">{t("ppay.status")}</dt>
            <dd><span className={`badge ${TONES[order.status] ?? "badge-warning"}`}>{statusLabel}</span></dd>
          </div>
        </dl>

        <div className="mt-6 rounded-lg bg-canvas p-4 text-center">
          <p className="text-[12px] font-medium text-muted">{t("ppay.amount")}</p>
          <p className="num mt-1 text-3xl font-bold">{formatMoney(order.amount, order.currency, lang)}</p>
        </div>

        {order.status === "paid" && (
          <div className="mt-5 rounded-lg bg-success-soft p-4 text-[14px]">
            <p className="font-semibold text-success">{t("ppay.paid")}</p>
            <p className="mt-1 text-muted">{t("ppay.paidHint")}</p>
            {order.receipt_number && (
              <p className="mt-2"><span className="text-muted">{t("ppay.receipt")}: </span><span className="num text-[13px]">{order.receipt_number}</span></p>
            )}
            {order.received_on && (
              <p className="mt-1"><span className="text-muted">{t("ppay.receivedOn")}: </span>{formatDate(order.received_on, "d MMM yyyy", lang)}</p>
            )}
          </div>
        )}

        {open && order.payment_url && (
          <div className="mt-5">
            <a href={order.payment_url} rel="noopener noreferrer" className="btn btn-primary w-full justify-center text-[15px]">{t("ppay.payNow")}</a>
            <p className="mt-2 text-center text-[13px] text-muted">{t("ppay.payNowHint")}</p>
          </div>
        )}

        {/* a refund is not a failure: explain it, do not show the danger panel */}
        {order.status === "refunded" && (
          <div className="mt-5 rounded-lg bg-warning-soft p-4 text-[14px] font-medium">{t("ppay.refunded")}</div>
        )}

        {["failed", "cancelled", "expired"].includes(order.status) && (
          <div className="mt-5 rounded-lg bg-danger-soft p-4 text-[14px] font-medium text-danger">{statusLabel}</div>
        )}

        <div className="mt-6 border-t border-line pt-4">
          <StatusPoller token={token} initialStatus={order.status} active={open}
            autoLabel={t("ppay.autoRefresh")} checkLabel={t("ppay.checkAgain")} />
        </div>
      </div>
      <p className="mt-4 text-center text-[12px] text-muted">{t("ppay.securedBy")}</p>
    </main>
  );
}
