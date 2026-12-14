import { raw } from "hono/html";
import type { JSX } from "hono/jsx/jsx-runtime";
import {
  BriefcaseBusiness,
  Check,
  ExternalLink,
  Eye,
  KeyRound,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  TriangleAlert,
  Upload,
  Zap,
} from "lucide-static";

export type IconName =
  | "jobs"
  | "search"
  | "logins"
  | "setup"
  | "plus"
  | "check"
  | "alert"
  | "external"
  | "trash"
  | "refresh"
  | "upload"
  | "eye"
  | "logo";

const SOURCES: Record<IconName, string> = {
  jobs: BriefcaseBusiness,
  search: Search,
  logins: KeyRound,
  setup: Settings,
  plus: Plus,
  check: Check,
  alert: TriangleAlert,
  external: ExternalLink,
  trash: Trash2,
  refresh: RefreshCw,
  upload: Upload,
  eye: Eye,
  logo: Zap,
};

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Lucide ships each icon as a pretty-printed SVG with an xmlns URL and its own class list.
 * Inline SVG in HTML needs neither, and the page must not contain any http(s) URL, so both
 * are dropped once here and the rest of the tag (`<svg ` + presentation attributes) is kept.
 */
function prepare(svg: string): { attrs: string; inner: string } {
  const compact = svg.replace(/\s+/g, " ").trim();
  const match = /^<svg([^>]*)>(.*)<\/svg>$/.exec(compact);
  if (match === null) throw new Error("Unexpected lucide-static SVG shape");
  const attrs = (match[1] ?? "")
    .replace(/\sxmlns="[^"]*"/, "")
    .replace(/\sclass="[^"]*"/, "")
    .trim();
  return { attrs, inner: (match[2] ?? "").replace(/>\s+</g, "><").trim() };
}

const PREPARED = Object.fromEntries(
  Object.entries(SOURCES).map(([name, svg]) => [name, prepare(svg)]),
) as Record<IconName, { attrs: string; inner: string }>;

export function Icon(props: { name: IconName; label?: string; class?: string }): JSX.Element {
  const { attrs, inner } = PREPARED[props.name];
  const cls = escapeAttr(props.class ?? "size-4 shrink-0");
  const a11y =
    props.label === undefined ? 'aria-hidden="true"' : `role="img" aria-label="${escapeAttr(props.label)}"`;
  return raw(`<svg class="${cls}" ${a11y} focusable="false" ${attrs}>${inner}</svg>`);
}
