"use server";
import { redirect } from "next/navigation";
import { endSession,getSessionUserId } from "@/lib/auth";
export async function beginReauthentication():Promise<void>{
  if(!await getSessionUserId()) redirect("/login");
  await endSession();
  redirect("/login?reauth=1");
}
