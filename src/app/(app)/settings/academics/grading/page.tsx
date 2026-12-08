import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHeader, Section } from "@/components/ui/Blocks";
import { gradingScale } from "@/dal/grading";
import { can, getT, requireSchool } from "@/lib/context";
import { ScaleEditor } from "./scale-editor";
import { saveGradingScaleAction } from "./actions";

/**
 * Academics → Grading scale.
 *
 * Reachable from Settings and from the Academics hub. The guard is
 * `academics.manage_grading`, which the migration grants to school_owner,
 * headmaster and school_admin — NOT to academic_officer, whose remit is the
 * structure and the results rather than the grade boundaries themselves.
 *
 * The page reads the scale through the DAL and hands it to a client editor. The
 * editor does the arithmetic for its live preview; the server action validates the
 * same rules again and the database's exclusion constraint is the final word.
 */
export default async function GradingScalePage() {
  const ctx = await requireSchool();
  // A readable redirect rather than a blank page for a caller without the remit.
  if (!can(ctx, "academics.manage_grading")) redirect("/forbidden");
  const t = await getT();
  const bands = await gradingScale(ctx);

  return (
    <>
      <PageHeader
        title={t("gs.title")}
        description={t("gs.subtitle")}
        actions={<Link href="/settings" className="btn btn-ghost">{t("common.back")}</Link>}
      />
      <Section>
        <div className="border-b border-line px-5 py-4">
          <p className="text-[13px] text-muted">{t("gs.rules")}</p>
        </div>
        <div className="p-5 sm:p-6">
          <ScaleEditor action={saveGradingScaleAction} bands={bands.map((b) => ({ name: b.name, min: b.min, max: b.max, description: b.description ?? "" }))} />
        </div>
      </Section>
    </>
  );
}
