# Design system

Direction: modern editorial enterprise SaaS — calm, structured, warm-neutral light theme. Tokens live in `src/app/globals.css` (`@theme`); never hard-code colours in pages.

## Colour tokens
| Token | Hex | Use |
|---|---|---|
| `canvas` | #F6F7F4 | app background |
| `surface` | #FFFFFF | panels, inputs |
| `ink` | #202B2A | primary text |
| `muted` | #5F6B68 | secondary text (darkened from #697572 to reach AA contrast on canvas) |
| `brand` / hover | #176B5B / #115647 | primary actions, active nav |
| `sage` | #E8F1EC | active nav, avatars, soft emphasis |
| `accent` | #C58B3C | sparse highlight (logo mark) |
| `line` | #E1E7E2 | dividers |
| success / warning / danger / info | #25815A / #A96D20 / #B74747 / #46769C | real states only, each with a soft tint |

## Typography
DM Sans Variable (self-hosted via `@fontsource-variable/dm-sans`, no network fetch) for UI; IBM Plex Mono (`.num`) for money, identifiers and dates. Titles 26–28px semibold; section 16px; body 14px; table 13.5px; helper 12px.

## Layout
Desktop: 248px sidebar (collapsible to 72px, state remembered) + 64px header + workspace max 1440px. Tablet (<1024px): sidebar becomes a drawer. Mobile (<768px): reduced header, bottom navigation (first four permitted items + More), tables become labelled cards (`data-table stack`). Spacing is a 4px scale.

## Components (`src/components`)
`ui/Form` (ActionForm, TextField, SelectField, SubmitButton, IdempotencyKey, FormSection), `ui/Dialog` (native `<dialog>`), `ui/ConfirmSubmit` (review-then-confirm for financial actions), `ui/Dropdown`, `ui/Toast`, `ui/Badge` (status + text, never colour alone), `ui/Blocks` (PageHeader, Section, Metric, Tabs, Pagination, SortTh, EmptyState, ErrorState, Avatar), `ui/Charts` (BarChart, TrendChart, ProgressBar — SVG/CSS, with hidden data lists for screen readers), `shell/AppShell`, `dashboard/dashboards`.

## Motion
150–220ms, `cubic-bezier(.2,.7,.2,1)`: page enter (via `template.tsx`), staggered metric entry, sidebar width, dropdown/dialog pop, toast, skeleton shimmer, chart bars/line draw. Everything is disabled under `prefers-reduced-motion`.

## Accessibility
Visible focus ring, skip link, semantic landmarks, labelled controls, `aria-invalid` + described errors, `aria-current` navigation, `aria-sort` headers, dialogs via native focus trap/Esc, table captions for screen readers.

## Rules
Same tokens, spacing and components on every screen; no gradients or decorative illustrations in the workspace; no fake metrics — empty states say what will appear and why it is empty. The product name is a placeholder in `src/lib/brand.ts`.
