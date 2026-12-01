# ShuleHub design system

Direction: **modern editorial enterprise SaaS** — calm, structured, warm neutrals, one brand colour.

## Tokens (`src/app/globals.css`, Tailwind v4 `@theme`)

| Token | Hex | Use |
|---|---|---|
| `bg` | #F6F7F4 | application background |
| `surface` | #FFFFFF | panels, tables, dialogs |
| `ink` | #202B2A | primary text |
| `muted` | #5F6B68 | secondary text (darkened from #697572 to pass AA on `bg`) |
| `brand` / `brand-hover` | #176B5B / #115647 | primary actions, active nav, focus ring |
| `sage` | #E8F1EC | active nav background, soft highlights |
| `amber` | #C58B3C | sparing highlight only |
| `line` | #E1E7E2 | borders and dividers |
| `success` `warning` `danger` `info` | #25815A #A96D20 #B74747 #46769C | real system states only |

Status badges always combine **colour + icon + text**; colour is never the only signal.

## Typography
DM Sans for UI (IBM Plex Mono through `.num` for money, identifiers, dates). Page title 26px/semibold,
panel title 15px/semibold, body 14–15px, table 13.5px, helper 12px. Loaded from Google Fonts with system fallbacks.

## Spacing & layout
4px scale. Sidebar 248px (72px collapsed, persisted), 56px sticky header, content max-width 1440px.
Mobile: slide-in drawer + bottom quick-navigation; wide tables scroll inside a focusable region; students list becomes cards.

## Components (`src/components/ui`, `src/components/shell`)
`AppShell` (sidebar, school switcher, breadcrumbs, search, language, account menu) · `PageHeader` · `Panel` · `Metric` ·
`Table/SortTh/Pagination` · `FilterBar` (URL-driven search + filters) · `Tabs` (link-based, each tab re-authorised) ·
`Input/Select/Textarea` · `ActionForm` (double-submit protection, toasts, inline errors) · `DialogForm` (native `<dialog>`) ·
`ConfirmAction` · `StatusBadge` · `EmptyState` · skeleton (`loading.tsx`) · error boundary (`error.tsx`) ·
Charts (`LineChart`, `BarChart`, `Donut`, `ProgressBar` — real data only, empty states when data is missing).

## Motion
150–260ms, ease-out. Page fade/raise, dialog pop, toast slide, drawer slide, staggered metric entrance, chart draw/grow,
skeleton shimmer. All disabled under `prefers-reduced-motion`.

## Accessibility
Skip link, visible focus ring, labelled controls, `aria-sort`, `aria-current`, dialog focus trap (native), live-region toasts,
semantic tables, 44px-class touch targets on mobile navigation. Target WCAG 2.2 AA — a formal audit is still outstanding.

## Localisation
English strings are the keys; Kiswahili lives in `src/lib/i18n/sw.ts` (≈ 870 strings). Missing keys fall back to English.
Money/date/phone helpers take locale, currency, timezone and date format as parameters (`src/lib/format.ts`).
