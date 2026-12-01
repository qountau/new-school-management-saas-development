import Link from "next/link";
import { Users, BookOpen } from "lucide-react";
import { requireSchool } from "@/lib/context";
import { rows, withUser } from "@/lib/db";
import { Avatar, EmptyState, PageHeader, Section } from "@/components/ui/Blocks";
import { formatDate } from "@/lib/format";

export default async function MyChildrenPage() {
  const ctx = await requireSchool();

  // Fetch children linked to this specific parent's user_id
  const children = await withUser(ctx.userId, async (db) => {
    return rows<{
      student_id: string;
      first_name: string;
      last_name: string;
      admission_number: string;
      class_name: string | null;
      relationship: string;
    }>(
      db,
      `select s.id as student_id, s.first_name, s.last_name, s.admission_number, 
              c.name as class_name, sg.relationship
       from public.students s
       join public.student_guardians sg on sg.school_id = s.school_id and sg.student_id = s.id
       join public.guardians g on g.school_id = sg.school_id and g.id = sg.guardian_id
       left join public.student_enrollments e on e.school_id = s.school_id and e.student_id = s.id and e.status = 'enrolled'
       left join public.classes c on c.school_id = e.school_id and c.id = e.class_id
       where s.school_id = $1 and g.user_id = $2`,
      [ctx.schoolId, ctx.userId]
    );
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="My Children"
        description="View your children's academic profiles and records."
      />

      {children.length === 0 ? (
        <Section>
          <EmptyState
            title="No children linked yet"
            description="If you haven't received an invitation link from the school, please contact the school office to link your child to your account."
          />
        </Section>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {children.map((child) => (
            <Link
              key={child.student_id}
              href={`/students/${child.student_id}`}
              className="panel group flex flex-col gap-4 p-5 transition-all hover:border-brand/50 hover:shadow-md"
            >
              <div className="flex items-center gap-3">
                <Avatar name={`${child.first_name} ${child.last_name}`} size={48} />
                <div className="min-w-0 flex-1">
                  <h3 className="truncate font-semibold text-ink group-hover:text-brand">
                    {child.first_name} {child.last_name}
                  </h3>
                  <p className="num text-[13px] text-muted">{child.admission_number}</p>
                </div>
              </div>

              <div className="mt-2 grid gap-2 text-sm text-muted">
                <div className="flex items-center gap-2">
                  <BookOpen className="size-4 shrink-0" />
                  <span className="truncate">
                    {child.class_name ? child.class_name : "Not currently enrolled"}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Users className="size-4 shrink-0" />
                  <span className="capitalize">{child.relationship}</span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}