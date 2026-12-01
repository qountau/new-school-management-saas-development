import { cookies } from "next/headers";
import { cache } from "react";
import { isLang, makeT, type Lang } from "./index";

export const getLocale = cache(async (): Promise<Lang> => {
  const v = (await cookies()).get("lang")?.value;
  return isLang(v) ? v : "en";
});

export async function getI18n() {
  const locale = await getLocale();
  return {
    locale,
    t: makeT(locale),
  };
}
