import { EmptyState, Metric, PageHeader, Section } from "@/components/ui/Blocks";
import { ProgressBar } from "@/components/ui/charts";
import { PlatformPaymentCheckout } from "@/components/subscription/platform-payment-checkout";
import { planOverview } from "@/dal/subscription";
import { getT, requireSchool } from "@/lib/context";
import { withUser } from "@/lib/db";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import type { Key } from "@/lib/i18n";
import { canManageSubscriptionPayment } from "@/lib/subscription-access";

export default async function SubscriptionPage() {
  const ctx = await requireSchool();
  const t = await getT();
  const { plan, usage, sub } = await planOverview(ctx);
  const canCheckout = canManageSubscriptionPayment(ctx);

  // Fetch outstanding platform subscription invoices using RLS-aware withUser()
  // This ensures the database enforces the tenant boundary, not just the app-level
  // school_id filter. withUser sets the authenticated role + JWT subject.
  const outstandingInvoices = await withUser(ctx.userId, async (db) => {
    const result = await db.query<{
      id: string; invoice_number: string; total_amount: string; currency: string;
      period_start: string; period_end: string; plan_key: string; billing_cycle: string;
    }>(
      `select id, invoice_number, total_amount::text, currency,
              period_start::text, period_end::text, plan_key, billing_cycle
       from public.platform_subscription_invoices
       where school_id = $1 and status = 'issued'
       order by period_start asc`,
      [ctx.schoolId],
    );
    return result.rows;
  });

  if (!plan) {
    return (
      <>
        <PageHeader title={t("sub.title")} description={t("sub.subtitle")} />
        <div className="panel"><EmptyState title={t("sub.unavailable")} description={t("sub.unavailableHint")} /></div>
      </>
    );
  }
  const money = (v: string) => formatMoney(v, ctx.settings.currency, ctx.lang);
  const pct = (used: number, max: number) => (max <= 0 ? 100 : Math.round((used / max) * 100));
  const rows = [
    { label: t("sub.students"), used: usage?.students ?? 0, max: plan.max_students },
    { label: t("sub.staff"), used: usage?.staff ?? 0, max: plan.max_staff },
    { label: t("sub.sms"), used: usage?.sms ?? 0, max: plan.max_sms_per_month },
  ];

  return (
    <>
      <PageHeader title={t("sub.title")} description={t("sub.subtitle")} />
      <div className="stagger grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Metric index={0} label={t("sub.plan")} value={plan.name} sub={plan.description} />
        <Metric index={1} label={t("sub.studentsUsed")} value={formatNumber(usage?.students ?? 0, ctx.lang)} sub={`${t("common.total")}: ${formatNumber(plan.max_students, ctx.lang)}`} tone={pct(usage?.students ?? 0, plan.max_students) >= 90 ? "danger" : "default"} />
        <Metric index={2} label={t("sub.staffUsed")} value={formatNumber(usage?.staff ?? 0, ctx.lang)} sub={`${t("common.total")}: ${formatNumber(plan.max_staff, ctx.lang)}`} />
        <Metric index={3} label={t("sub.price")} value={Number(plan.price_monthly) === 0 ? t("sub.free") : money(plan.price_monthly)} sub={t("sub.perMonth")} />
      </div>
      <Section title={t("sub.usageTitle")} description={t("sub.usageHint", { m: formatNumber(plan.max_sms_per_month, ctx.lang) })} className="mt-6">
        <div className="space-y-5 p-5">
          {rows.map((r) => (
            <ProgressBar key={r.label} value={pct(r.used, r.max)} label={r.label} right={`${formatNumber(r.used, ctx.lang)} / ${formatNumber(r.max, ctx.lang)}`} />
          ))}
        </div>
      </Section>
      {sub && (
        <Section title={t("sub.billingTitle")} className="mt-6">
          <dl className="grid gap-4 p-5 sm:grid-cols-2">
            <div><dt className="text-[12.5px] text-muted">{t("common.status")}</dt><dd className="mt-0.5 text-[14px]">{t(`sub.status.${sub.status}` as Key)}</dd></div>
            {sub.renews_on && <div><dt className="text-[12.5px] text-muted">{t("sub.renewsOn")}</dt><dd className="num mt-0.5 text-[14px]">{formatDate(sub.renews_on, ctx.settings.dateFormat, ctx.lang)}</dd></div>}
          </dl>
        </Section>
      )}

      {/* Platform subscription payment section */}
      {(outstandingInvoices.length > 0 || sub || !canCheckout) && (
        <Section
          title={outstandingInvoices.length > 0 ? "Subscription Payment" : "Subscription"}
          description={outstandingInvoices.length > 0
            ? "You have outstanding subscription invoices. Pay using mobile money below."
            : "Your subscription is current. No payment needed."}
          className="mt-6"
        >
          <div className="p-5">
            {canCheckout ? (
              <PlatformPaymentCheckout
                invoices={outstandingInvoices.map((i) => ({
                  id: i.id,
                  invoice_number: i.invoice_number,
                  total_amount: i.total_amount,
                  currency: i.currency,
                  period_start: i.period_start,
                  period_end: i.period_end,
                  plan_key: i.plan_key,
                  billing_cycle: i.billing_cycle,
                }))}
                schoolId={ctx.schoolId}
              />
            ) : (
              <div role="note" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
                An authorized school administrator must complete subscription payments. You can still view the current plan and usage above.
              </div>
            )}
          </div>
        </Section>
      )}
    </>
  );
}
