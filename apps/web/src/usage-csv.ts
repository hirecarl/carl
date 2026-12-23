import { usageExport } from "@carl/billing";
import { formatUsd } from "@carl/core";
import type { MicroUsd } from "@carl/core";
import { redirect } from "react-router";
import { z } from "zod";
import type { Services } from "./dashboard-session.js";

const month = z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/);

const types = {
  task: "Task",
  topup: "Top-up",
  grant: "Monthly credits",
  expire: "Monthly credits expired",
  refund: "Refund",
};

const header = [
  "Date (UTC)",
  "Type",
  "Model (USD)",
  "Server time (USD)",
  "Paid tools (USD)",
  "Carl fee (USD)",
  "Balance change (USD)",
];

/** Plain decimal dollars, so spreadsheets read the cell as a number. */
const dollars = (amount: MicroUsd) => formatUsd(amount).slice(1);

type Row = Awaited<ReturnType<typeof usageExport>>[number];

function cells(row: Row) {
  const adds = row.type === "topup" || row.type === "grant";
  const costs =
    row.type === "task"
      ? [row.model, row.sandbox, row.tools, row.fee].map(dollars)
      : ["", "", "", ""];
  return [
    new Date(row.at).toISOString().slice(0, 19).replace("T", " "),
    types[row.type],
    ...costs,
    `${adds || row.total === 0 ? "" : "-"}${dollars(row.total)}`,
  ];
}

/** One UTC month of the active organization's charges and credits, as a CSV download. */
export async function usageCsv(request: Request, { auth, db, config }: Services) {
  const session = await auth.session(request.headers);
  if (!session) return redirect("/");
  if (!session.org) return redirect("/app?error=not-allowed");
  const parsed = month.safeParse(new URL(request.url).searchParams.get("month"));
  if (!parsed.success) return new Response("Choose a month, like 2026-12", { status: 400 });
  const from = new Date(`${parsed.data}-01T00:00:00Z`);
  const rows = await usageExport(db, session.org.id, {
    from: from.getTime(),
    to: Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1),
    feeBps: config.CARL_FEE_BPS,
  });
  // No cell can hold a comma, a quote or a formula: they are all fixed labels, dates and numbers.
  const csv = [header, ...rows.map(cells)].map((row) => `${row.join(",")}\r\n`).join("");
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="carl-usage-${parsed.data}.csv"`,
    },
  });
}
