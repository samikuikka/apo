import { Skeleton } from "@/components/ui/skeleton";

export default function RunsLoading() {
  return (
    <div role="status" aria-label="Loading runs" className="h-full">
      <span className="sr-only">Loading runs</span>
      <div aria-hidden="true">
        <div className="flex h-14 items-center gap-2 border-b border-border px-6">
          <Skeleton className="h-8 w-48 motion-reduce:animate-none" />
          <Skeleton className="h-8 w-20 motion-reduce:animate-none" />
          <Skeleton className="hidden h-8 w-20 motion-reduce:animate-none sm:block" />
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-6 border-b border-border px-6 py-3 sm:grid-cols-[minmax(0,1fr)_8rem_5rem]">
          <Skeleton className="h-3 w-12 motion-reduce:animate-none" />
          <Skeleton className="hidden h-3 w-20 motion-reduce:animate-none sm:block" />
          <Skeleton className="h-3 w-14 motion-reduce:animate-none" />
        </div>
        {Array.from({ length: 8 }, (_, index) => (
          <div key={index} className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-6 border-b border-border/60 px-6 py-4 sm:grid-cols-[minmax(0,1fr)_8rem_5rem]">
            <div className="space-y-2">
              <Skeleton className="h-3 w-40 max-w-full motion-reduce:animate-none" />
              <Skeleton className="h-3 w-24 max-w-full motion-reduce:animate-none" />
            </div>
            <Skeleton className="hidden h-3 w-20 motion-reduce:animate-none sm:block" />
            <Skeleton className="h-3 w-14 motion-reduce:animate-none" />
          </div>
        ))}
      </div>
    </div>
  );
}
