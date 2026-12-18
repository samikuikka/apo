"use client";

/** One label and its value, the value starting at a fixed column so a wide panel does not pull the two apart. */
export function MetadataRow({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="grid grid-cols-[9rem_minmax(0,1fr)] items-baseline gap-x-4 border-b border-border/60 py-1.5 last:border-b-0">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="min-w-0 text-sm text-foreground [overflow-wrap:anywhere]">{value}</div>
    </div>
  );
}
