import "server-only";
import type { SchoolCtx } from "@/lib/context";
import { one, rows, withUser } from "@/lib/db";
import { need } from "./guard";
import { currentYearId } from "./academics";

export const WEEKDAYS = [1, 2, 3, 4, 5] as const;
export type Slot = {
  id: string; class_id: string; class_name: string; stream_id: string | null; stream_name: string | null;
  weekday: number; period: number; subject_id: string | null; subject_name: string | null;
  teacher: string | null; room: string | null; starts_at: string; ends_at: string;
};

export async function timetableOverview(ctx: SchoolCtx, classId: string | null) {
  need(ctx, "academics.view");
  return withUser(ctx.userId, async (db) => {
    const s = ctx.schoolId;
    const classes = await rows<{ id: string; name: string; stream_count: number }>(db,
      `select c.id, c.name, (select count(*)::int from public.streams st where st.school_id = c.school_id and st.class_id = c.id) as stream_count
       from public.classes c where c.school_id = $1 order by c.level_group desc, c.level_order, c.name`, [s]);
    const active = classId && classes.some((c) => c.id === classId) ? classId : classes[0]?.id ?? null;
    if (!active) return { classes, active: null, streams: [], slots: [], subjects: [], teachers: [] };
    const year = await currentYearId(db, s);
    const slots = await rows<Slot>(db,
      `select ts.id, ts.class_id, c.name as class_name, ts.stream_id, st.name as stream_name, ts.weekday, ts.period,
              ts.subject_id, sub.name as subject_name, p.full_name as teacher, ts.room,
              ts.starts_at::text, ts.ends_at::text
       from public.timetable_slots ts
       join public.classes c on c.school_id = ts.school_id and c.id = ts.class_id
       left join public.streams st on st.school_id = ts.school_id and st.id = ts.stream_id
       left join public.subjects sub on sub.school_id = ts.school_id and sub.id = ts.subject_id
       left join public.school_memberships m on m.school_id = ts.school_id and m.id = ts.membership_id
       left join public.profiles p on p.id = m.user_id
       where ts.school_id = $1 and ts.class_id = $2 and ts.academic_year_id = $3
       order by ts.weekday, ts.period`, [s, active, year ?? "00000000-0000-0000-0000-000000000000"]);
    const streams = await rows<{ id: string; class_id: string; name: string }>(db,
      "select id, class_id, name from public.streams where school_id = $1 and class_id = $2 order by name", [s, active]);
    const subjects = await rows<{ id: string; name: string }>(db,
      `select sub.id, sub.name from public.subjects sub
       where sub.school_id = $1 and exists (select 1 from public.class_subjects cs where cs.school_id = sub.school_id and cs.subject_id = sub.id and cs.class_id = $2)
       order by lower(sub.name)`, [s, active]);
    const teachers = await rows<{ id: string; name: string }>(db,
      `select m.id, coalesce(nullif(p.full_name, ''), 'Member') as name
       from public.school_memberships m join public.profiles p on p.id = m.user_id
       where m.school_id = $1 and m.status = 'active'
         and exists (select 1 from public.membership_roles mr join public.roles r on r.id = mr.role_id and r.school_id = mr.school_id
                     where mr.membership_id = m.id and r.key in ('teacher', 'academic_officer', 'headmaster'))
       order by 2`, [s]);
    return { classes, active, streams, slots, subjects, teachers };
  });
}

