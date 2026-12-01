// Feature flags read from the environment. Everything here defaults to OFF.
/** Online fee collection stays hidden until the AzamPay flow has been verified end-to-end in the gateway sandbox. */
export const onlinePaymentsEnabled = () => process.env.ONLINE_PAYMENTS_ENABLED === "on";

/**
 * Pilot-school allowlist for online payments. Value: comma-separated school UUIDs
 * or slugs. Empty/unset = all schools may use online payments (NOT recommended —
 * run one pilot school first). Applies only when ONLINE_PAYMENTS_ENABLED=on.
 */
export const onlinePaymentsPilotAllows = (schoolId: string, slug?: string | null) => {
  const raw = process.env.ONLINE_PAYMENTS_PILOT_SCHOOL?.trim();
  if (!raw) return true;
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return ids.includes(schoolId) || (slug != null && ids.includes(slug));
};
