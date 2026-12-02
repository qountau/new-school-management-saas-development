export type SubscriptionPaymentContext = {
  isPlatformAdmin: boolean;
  perms: ReadonlySet<string>;
};

/** UI visibility only; the API and SQL function independently authorize checkout. */
export function canManageSubscriptionPayment(ctx: SubscriptionPaymentContext): boolean {
  return ctx.isPlatformAdmin || ctx.perms.has("settings.manage");
}
