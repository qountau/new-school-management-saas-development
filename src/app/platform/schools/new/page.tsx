import { PageHeader } from "@/components/ui/Blocks";
import { activePlans } from "@/dal/platform";
import { requirePlatformAdmin } from "@/lib/context";
import { formatMoney } from "@/lib/format";
import { createSchoolAction } from "../../actions";
import { NewSchoolForm } from "../../_components/forms";

export default async function NewSchoolPage() {
  const ctx = await requirePlatformAdmin();
  const plans = await activePlans(ctx);
  return (
    <>
      <PageHeader title="New school" description="Create a school and its owner account in one step. Only you can do this; schools cannot sign themselves up." />
      <div className="max-w-3xl">
        <NewSchoolForm action={createSchoolAction} plans={plans.map((p) => ({ key: p.key, name: p.name, price: Number(p.price_monthly) === 0 ? "free" : `${formatMoney(p.price_monthly, "TZS", "en")}/month` }))} />
      </div>
    </>
  );
}
