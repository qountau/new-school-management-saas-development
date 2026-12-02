import type { Ctx } from "@/lib/context";

type ProvisioningIdentity = Pick<Ctx, "userId" | "isPlatformAdmin">;
type SettingReader = (userId: string) => Promise<string | null>;

/** Only the exact persisted value `on` enables ordinary-user school creation. */
export function selfServiceSchoolRegistrationEnabled(value: string | null | undefined): boolean {
  return value === "on";
}

async function readSelfServiceSetting(userId: string): Promise<string | null> {
  const { one, withUser } = await import("@/lib/db");
  const row = await withUser(userId, (db) => one<{ value: string }>(db,
    "select value from public.system_settings where key = 'self_service_school_registration'"));
  return row?.value ?? null;
}

/** Application-layer mirror of the authoritative register_school database policy. */
export async function canProvisionSchool(
  identity: ProvisioningIdentity,
  readSetting: SettingReader = readSelfServiceSetting,
): Promise<boolean> {
  if (identity.isPlatformAdmin) return true;
  return selfServiceSchoolRegistrationEnabled(await readSetting(identity.userId));
}
