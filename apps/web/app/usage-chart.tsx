import { formatUsd } from "@carl/core";
import type { MicroUsd } from "@carl/core";
import { useState } from "react";
import { shortDay } from "./dates.js";

export interface DailySpend {
  readonly daily: readonly { readonly date: string; readonly amount: MicroUsd }[];
  readonly total: MicroUsd;
  readonly average: MicroUsd;
}

const width = 600;
const slot = 20;
const gap = 4;

/** A column with a rounded top and a square foot on the baseline. */
function column(x: number, height: number, plot: number) {
  const radius = Math.min(4, height);
  const right = x + slot - gap;
  const top = plot - height;
  return `M${String(x)} ${String(plot)}V${String(top + radius)}q0 ${String(-radius)} ${String(radius)} ${String(-radius)}H${String(right - radius)}q${String(radius)} 0 ${String(radius)} ${String(radius)}V${String(plot)}Z`;
}

/** Thirty daily columns. Pointing at one reads it out above; the table below lists them all. */
export function UsageChart({
  daily,
  total,
  average,
  height = 160,
}: DailySpend & { readonly height?: number }) {
  const [active, setActive] = useState<number>();
  const peak = Math.max(1, ...daily.map(({ amount }) => amount));
  const day = active === undefined ? undefined : daily[active];
  const ticks = [daily[0], daily[Math.floor(daily.length / 2)], daily.at(-1)];
  return (
    <div className="chart">
      <p className="chart-readout">
        {day ? (
          <span>
            <strong>{formatUsd(day.amount)}</strong> on {shortDay(day.date)}
          </span>
        ) : (
          <span>
            <strong>{formatUsd(total)}</strong> total
          </span>
        )}
        <span>
          <strong>{formatUsd(average)}</strong> a day on average
        </span>
      </p>
      <svg
        viewBox={`0 0 ${String(width)} ${String(height)}`}
        role="img"
        aria-label={`Daily Carl charges for the last 30 UTC days. Total ${formatUsd(total)}.`}
        onPointerLeave={() => {
          setActive(undefined);
        }}
      >
        {[0, 0.5].map((share) => (
          <line key={share} x2={width} y1={height * share + 0.5} y2={height * share + 0.5} />
        ))}
        {daily.map(({ date, amount }, index) => (
          <g
            key={date}
            onPointerEnter={() => {
              setActive(index);
            }}
          >
            <rect className="hit" x={index * slot} width={slot} height={height} />
            {amount > 0 && (
              <path
                className="bar"
                d={column(
                  index * slot + gap / 2,
                  Math.max(3, (amount / peak) * (height - 6)),
                  height,
                )}
              />
            )}
          </g>
        ))}
        <line x2={width} y1={height} y2={height} />
      </svg>
      <p className="chart-axis" aria-hidden="true">
        {ticks.map((tick) => tick && <span key={tick.date}>{shortDay(tick.date)}</span>)}
      </p>
    </div>
  );
}
