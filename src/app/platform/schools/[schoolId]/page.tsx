import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { EmptyState, Metric, PageHeader, Section, Tabs } from "@/components/ui/Blocks";
import { activePlans, platformAudit, platformSchool } from "@/dal/platform";
import { requirePlatformAdmin } from "@/lib/context";
import { formatDate, formatDateTime, formatMoney } from "@/lib/format";
import { NEEDS_REASON, TRANSITIONS, UUID_RE, accessState, auditLabel, transitionLabel } from "@/lib/platform";
import { changePlanAction, changeStatusAction, issueSetupLinkAction, recordPlanPaymentAction } from "../../actions";
import { ActionModal, Field } from "../../_components/forms";
import { AccessBadge, Meter, SchoolStatusBadge } from "../../_components/bits";

const TABS = [["overview", "Overview"], ["subscription", "Subscription"], ["owners", "Owners & access"], ["activity", "Activity"], ["settings", "Status"]] as const;
const d = (v: string | Date | null | undefined) => (v ? formatDate(v, "d MMM yyyy", "en") : "—");

export default async function SchoolPage({ params, searchParams }: { params: Promise<{ schoolId: string }>; searchParams: Promise<{ tab?: string }> }) {
  const ctx = await requirePlatformAdmin();
  const { schoolId } = await params;
  if (!UUID_RE.test(schoolId)) notFound();
  const wanted = (await searchParams).tab;
  const tab = TABS.find(([k]) => k === wanted)?.[0] ?? "overview";
  const [detail, plans, audit] = await Promise.all([
    platformSchool(ctx, schoolId),
    tab === "subscription" ? activePlans(ctx) : Promise.resolve([]),
    tab === "activity" ? platformAudit(ctx, { schoolId, page: 1, size: 30 }) : Promise.resolve({ list: [], total: 0 }),
  ]);
  if (!detail) notFound();
  const { school: s, subscription: sub, usage: u, owners } = detail;
  const state = accessState(sub?.plan_key ?? null, sub?.status ?? null, sub?.renews_on ?? null);
  const base = `/platform/schools/${s.id}`;

  return (
    <>
      <Link href="/platform/schools" className="mb-3 inline-flex items-center gap-1.5 text-[13px] font-medium text-muted hover:text-ink"><ArrowLeft className="size-4" aria-hidden />All schools</Link>
      <PageHeader title={s.name} description={`${s.slug} · ${s.school_type === "combined" ? "Primary & secondary" : s.school_type} school${s.region ? ` · ${s.region}` : ""}`}
        actions={<><SchoolStatusBadge status={s.status} /><AccessBadge plan={sub?.plan_key ?? null} status={sub?.status ?? null} renewsOn={sub?.renews_on ?? null} /></>} />
      <Tabs current={tab} items={TABS.map(([id, label]) => ({ id, label, href: `${base}?tab=${id}` }))} />

      {tab === "overview" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="grid gap-4 sm:grid-cols-3 lg:col-span-3">
            <Metric label="Enrolled students" value={u.students.toLocaleString("en-GB")} sub={`${u.students_30d} new in 30 days`} />
            <Metric label="Active members" value={u.members.toLocaleString("en-GB")} sub={`${u.campuses} campus${u.campuses === 1 ? "" : "es"}`} />
            <Metric label="Open support tickets" value={detail.tickets.open} sub={`${detail.tickets.total} in total`} tone={detail.tickets.open > 0 ? "danger" : "default"} />
          </div>
          <Section title="School details" className="lg:col-span-2">
            <dl className="grid gap-x-6 gap-y-4 p-5 text-[14px] sm:grid-cols-2">
              {[["Registered", d(s.created_at)], ["Registration number", s.registration_number ?? "—"], ["Phone", s.phone ?? "—"], ["Email", s.email ?? "—"], ["Region", s.region ?? "—"], ["District", s.district ?? "—"]].map(([k, v]) => (
                <div key={k}><dt className="text-[12.5px] text-muted">{k}</dt><dd className="font-medium">{v}</dd></div>
              ))}
            </dl>
          </Section>
          <Section title="Usage vs plan">
            {sub ? (
              <div className="space-y-4 p-5">
                <Meter label="Students" used={u.students} max={sub.max_students} />
                <Meter label="Staff" used={u.staff} max={sub.max_staff} />
                <Meter label="SMS this month" used={u.sms_month} max={sub.max_sms} />
              </div>
            ) : <EmptyState title="No subscription" description="Choose a plan on the Subscription tab." />}
          </Section>
          {detail.tickets.recent.length > 0 && (
            <Section title="Recent support tickets" className="lg:col-span-3">
              <ul className="divide-y divide-line text-[14px]">
                {detail.tickets.recent.map((t) => <li key={t.ticket_number} className="flex flex-wrap justify-between gap-2 px-5 py-3"><span><span className="num text-muted">#{t.ticket_number}</span> {t.subject}</span><span className="text-muted">{t.status.replace("_", " ")} · {t.priority} · {d(t.created_at)}</span></li>)}
              </ul>
            </Section>
          )}
        </div>
      )}

      {tab === "subscription" && (
        <div className="grid gap-6 lg:grid-cols-3">
          <Section title="Current subscription" className="lg:col-span-2">
            {sub ? (
              <>
                <dl className="grid gap-x-6 gap-y-4 p-5 text-[14px] sm:grid-cols-2">
                  {[["Plan", sub.plan_name], ["Price", Number(sub.price_monthly) === 0 ? "Free" : `${formatMoney(sub.price_monthly, "TZS", "en")} / month`], ["State", ""], ["Renews / expires", d(sub.renews_on)], ["Last changed", `${d(sub.changed_at)}${sub.changed_by ? ` by ${sub.changed_by}` : ""}`]].map(([k, v]) => (
                    <div key={k}><dt className="text-[12.5px] text-muted">{k}</dt><dd className="font-medium">{k === "State" ? <AccessBadge plan={sub.plan_key} status={sub.status} renewsOn={sub.renews_on} /> : v}</dd></div>
                  ))}
                </dl>
                <div className="flex flex-wrap gap-2 border-t border-line p-4">
                  <ActionModal action={recordPlanPaymentAction} trigger="Record plan payment" title="Record a plan payment" description="Use the bank slip or mobile-money transaction ID. The subscription is extended from today, or from its current renewal date if that is later." submitLabel="Record payment" triggerClass="btn btn-primary btn-sm">
                    <input type="hidden" name="school_id" value={s.id} />
                    <div className="grid grid-cols-2 gap-3">
                      <Field label="Months paid"><input name="months" type="number" min={1} max={24} defaultValue={1} required className="input" /></Field>
                      <Field label="Amount received (TZS)"><input name="amount" inputMode="decimal" required className="input" autoComplete="off" /></Field>
                    </div>
                    <Field label="Method"><select name="method" className="input" defaultValue="mobile_money"><option value="mobile_money">Mobile money</option><option value="bank_transfer">Bank transfer</option><option value="cheque">Cheque</option><option value="cash">Cash</option></select></Field>
                    <Field label="Transaction reference" hint="Required except for cash. It can only be used once."><input name="reference" className="input num" autoComplete="off" maxLength={60} /></Field>
                  </ActionModal>
                  <ActionModal action={changePlanAction} trigger="Change plan" title="Change plan" description="The new plan starts today and renews one month from now." submitLabel="Change plan">
                    <input type="hidden" name="school_id" value={s.id} />
                    <Field label="New plan"><select name="plan" defaultValue={sub.plan_key} className="input">{plans.map((p) => <option key={p.key} value={p.key}>{p.name} · {Number(p.price_monthly) === 0 ? "free" : `${formatMoney(p.price_monthly, "TZS", "en")}/month`}</option>)}</select></Field>
                    <Field label="Reason" hint="Saved in the audit log."><textarea name="reason" required minLength={5} maxLength={300} rows={2} className="input" /></Field>
                  </ActionModal>
                </div>
              </>
            ) : <EmptyState title="No subscription" description="This school was created without a plan." />}
          </Section>
          <Section title="Plan payments">
            {detail.plan_payments.length === 0 ? <EmptyState title="No payments recorded" /> : (
              <ul className="divide-y divide-line text-[13.5px]">
                {detail.plan_payments.map((p, i) => (
                  <li key={i} className="px-5 py-3"><div className="flex justify-between"><span className="num font-medium">{formatMoney(p.amount, "TZS", "en")}</span><span className="text-muted">{d(p.created_at)}</span></div><p className="text-[12.5px] text-muted">{p.months} month{p.months === 1 ? "" : "s"} · {p.method.replace("_", " ")}{p.reference ? ` · ${p.reference}` : ""} · paid through {d(p.paid_through)}</p></li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}

      {tab === "owners" && (
        <Section title="School owners" description="Owners run the school. Activation and recovery instructions are delivered directly through configured email.">
          {owners.length === 0 ? <EmptyState title="No active owner" description="This school has nobody who can manage it. Contact support before it is used." /> : (
            <ul className="divide-y divide-line">
              {owners.map((o) => (
                <li key={o.email ?? o.since} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                  <div><p className="font-medium">{o.name ?? "Owner"}</p><p className="text-[13px] text-muted">{o.email}{o.phone ? ` · ${o.phone}` : ""} · since {d(o.since)}</p></div>
                  {o.email && (
                    <ActionModal action={issueSetupLinkAction} trigger="Send activation email" title="Send owner activation email" ownerLabel={s.name}
                      description={`This creates a one-time link for ${o.email} to choose a new password. It replaces any earlier link and signs them out of other devices when used.`} submitLabel="Create link">
                      <input type="hidden" name="school_id" value={s.id} /><input type="hidden" name="email" value={o.email} />
                    </ActionModal>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {tab === "activity" && (
        <Section title="History for this school">
          {audit.list.length === 0 ? <EmptyState title="No admin actions yet" /> : (
            <ul className="divide-y divide-line text-[14px]">
              {audit.list.map((a) => {
                const m = a.metadata as Record<string, string | undefined>;
                return <li key={a.id} className="px-5 py-3"><div className="flex flex-wrap justify-between gap-2"><span className="font-medium">{auditLabel(a.action)}{m.from && m.to ? `: ${m.from} → ${m.to}` : ""}</span><span className="text-muted">{a.actor_name ?? "System"} · {formatDateTime(a.created_at, "d MMM yyyy HH:mm", "en")}</span></div>{m.reason && <p className="text-[13px] text-muted">Reason: {m.reason}</p>}</li>;
              })}
            </ul>
          )}
        </Section>
      )}

      {tab === "settings" && (
        <Section title="School status" description="Suspending blocks access and can be undone. Closing archives the school: nothing is deleted. Permanent deletion is not available here.">
          <div className="flex flex-wrap gap-2 p-5">
            {(TRANSITIONS[s.status] ?? []).map((target) => (
              <ActionModal key={target} action={changeStatusAction} trigger={transitionLabel(s.status, target)} title={`${transitionLabel(s.status, target)} ${s.name}?`}
                tone={target === "active" ? "primary" : "danger"} triggerClass={target === "active" ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"} submitLabel={transitionLabel(s.status, target)}
                description={target === "closed" ? "The school and its users lose access. All records are kept and it can be restored." : target === "suspended" ? "The school's users lose access until you activate it again." : "The school's users get access."}>
                <input type="hidden" name="school_id" value={s.id} /><input type="hidden" name="target" value={target} />
                <Field label={NEEDS_REASON.has(target) ? "Reason" : "Note (optional)"} hint="Saved in the audit log."><textarea name="reason" required={NEEDS_REASON.has(target)} minLength={NEEDS_REASON.has(target) ? 5 : undefined} maxLength={500} rows={3} className="input" /></Field>
              </ActionModal>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}
