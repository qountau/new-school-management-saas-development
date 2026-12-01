import { onlinePaymentsEnabled } from "@/lib/flags";
import Link from "next/link";
import { CopyField } from "@/components/payments/CopyField";
import { ActionForm, CheckField, FormSection, SubmitButton, TextField } from "@/components/ui/Form";
import { PageHeader, Section } from "@/components/ui/Blocks";
import { gatewaySettings } from "@/dal/payments";
import { getT, requireSchool } from "@/lib/context";
import { appOrigin } from "@/lib/payments/gateway";
import { getHosts } from "@/lib/payments/azampay/config";
import { makePaymentsT } from "@/lib/i18n/payments";
import { saveGatewayAction, testGatewayAction } from "./actions";

const sandboxHosts = getHosts("sandbox");
const prodHosts = getHosts("production");

export default async function PaymentGatewaySettingsPage() {
  const ctx = await requireSchool("settings.manage");
  const t = await getT();
  const tp = makePaymentsT(ctx.lang);
  const current = await gatewaySettings(ctx);
  const origin = await appOrigin();
  const webhookUrl = `${origin}/api/payments/azampay/webhook`;

  return (
    <>
      <PageHeader title={tp("pset.title")} description={tp("pset.subtitle")} actions={
        onlinePaymentsEnabled() ? <Link href="/finance/payments/online" className="btn btn-secondary">{tp("pon.title")}</Link> : undefined
      } />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Section>
          <ActionForm action={saveGatewayAction} className="space-y-5">
            <FormSection title={tp("pset.provider")} description={tp("pset.hint")}>
              <div className="grid gap-4">
                <TextField name="base_url" label={tp("pset.baseUrl")} required defaultValue={current?.base_url ?? sandboxHosts.apiBaseUrl}
                  hint={tp("pset.baseUrlHint")} placeholder={sandboxHosts.apiBaseUrl} autoComplete="off" />
                <div className="grid gap-4 sm:grid-cols-2">
                  <TextField name="vendor_id" label={tp("pset.clientId")} required defaultValue={current?.vendor_id} autoComplete="off" />
                <TextField name="api_key" label={tp("pset.apiKey")} required={!current} autoComplete="off"
                  hint={current ? `${current.api_key_masked} — ${tp("pset.masked")}` : undefined} />
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <TextField name="api_secret" label={tp("pset.clientSecret")} required={!current} type="password" autoComplete="new-password"
                    hint={current ? tp("pset.masked") : undefined} />
                  <TextField name="webhook_secret" label={tp("pset.webhookSecret")} type="password" autoComplete="new-password"
                    hint={current?.webhook_secret_set ? tp("pset.masked") : tp("pset.webhookSecretHint")} />
                </div>
                <CheckField name="is_active" label={tp("pset.active")} defaultChecked={current ? current.is_active : true} />
              </div>
              <p className="hint">{tp("pset.activeHint")}</p>
            </FormSection>
            <div className="flex justify-end gap-2 border-t border-line pt-5">
              <SubmitButton>{t("common.save")}</SubmitButton>
            </div>
          </ActionForm>
          {current && (
            <div className="border-t border-line pt-5">
              <ActionForm action={testGatewayAction} resetOnSuccess>
                <SubmitButton variant="secondary">{tp("pset.test")}</SubmitButton>
              </ActionForm>
            </div>
          )}
        </Section>

        <Section>
          <FormSection title={tp("pset.webhookUrl")} description={tp("pset.webhookUrlHint")}>
            <CopyField value={webhookUrl} copyLabel={tp("pod.copy")} copiedLabel={tp("pod.copied")} failLabel={tp("pod.copyFail")} />
          </FormSection>
          <div className="mt-2 rounded-lg bg-canvas p-4 text-[13px] text-muted">
            <p><span className="font-medium text-ink">{tp("pset.sandboxHost")}:</span> {sandboxHosts.apiBaseUrl}</p>
            <p><span className="font-medium text-ink">{tp("pset.productionHost")}:</span> {prodHosts.apiBaseUrl}</p>
            <p className="mt-1">{current ? `${tp("pset.configured")} · Client ID: ${current.vendor_id}` : tp("pset.notConfigured")}</p>
          </div>
        </Section>
      </div>
    </>
  );
}
