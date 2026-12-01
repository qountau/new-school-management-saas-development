import { redirect } from "next/navigation";
import { getCtx } from "@/lib/context";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  redirect((await getCtx()) ? "/dashboard" : "/login");
}

