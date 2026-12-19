import { ReservationError, microUsd, reservationId } from "@carl/core";
import type {
  Ledger,
  LedgerAccount,
  LedgerEntry,
  MicroUsd,
  Reservation,
  ReservationId,
  SpendRequest,
  TokenCount,
} from "@carl/core";
import { PRICE_TABLE_VERSION, clampSettlement } from "@carl/metering";

export function newReservation(
  request: SpendRequest,
  createdAt: number,
  id = reservationId.parse(crypto.randomUUID()),
) {
  const reservation: Reservation = { id, request };
  const entry: LedgerEntry = {
    kind: "reserve",
    reservationId: id,
    idempotencyKey: `reserve:${id}`,
    memberId: request.memberId,
    taskId: request.taskId,
    spendKind: request.kind,
    amount: request.maxCost,
    priceTableVersion: PRICE_TABLE_VERSION,
    ...(request.modelSpec && { modelSpec: request.modelSpec }),
    createdAt,
  };
  return { reservation, entry };
}

export async function closeReservation(
  ledger: Pick<Ledger, "append" | "entries">,
  account: LedgerAccount,
  id: ReservationId,
  now: number,
  close:
    | {
        kind: "settle";
        actual: MicroUsd;
        tokens?: TokenCount | undefined;
        onOverrun?: (amount: MicroUsd) => void;
      }
    | { kind: "release" },
): Promise<void> {
  const entries = await ledger.entries(account, { reservationId: id });
  const held = entries.find((entry) => entry.kind === "reserve");
  if (held?.kind !== "reserve") throw new ReservationError("Reservation was not found");

  if (entries.some(({ kind }) => kind === "settle" || kind === "release")) return;

  const { charged, overrun } = clampSettlement(
    held.amount,
    close.kind === "settle" ? close.actual : microUsd(0),
  );
  // A hold of zero is a charge waived on purpose (the workspace's own key paid): nothing to log.
  const waived = held.amount === 0;

  await ledger.append(account, {
    ...held,
    kind: close.kind,
    amount: charged,
    idempotencyKey: `terminal:${id}`,
    createdAt: now,
    tokens: close.kind === "settle" ? close.tokens : undefined,
  });
  if (close.kind === "settle" && overrun > 0 && !waived) close.onOverrun?.(overrun);
}
