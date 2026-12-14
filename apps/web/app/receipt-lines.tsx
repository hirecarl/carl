export function ReceiptLines({
  lines,
}: {
  readonly lines: readonly { readonly label: string; readonly value: string }[];
}) {
  return (
    <dl className="receipt">
      {lines.map(({ label, value }) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
