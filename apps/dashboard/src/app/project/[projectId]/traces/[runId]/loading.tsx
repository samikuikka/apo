import { Skeleton } from "@/components/ui/skeleton";

const TREE_ROWS = [0, 1, 2, 2, 3, 2, 1, 2, 3, 3, 2, 1, 2, 1];

// The trace page's own loading state, in the shape of the page: the call
// tree on the left, the selected call on the right. Without it a trace
// borrows the trace list's skeleton, as would stepping to the next trace.
export default function TraceLoading() {
  return (
    <div role="status" aria-label="Loading trace" className="h-full">
      <span className="sr-only">Loading trace</span>
      <div aria-hidden="true" className="flex h-full min-h-0">
        <div className="hidden w-[34%] min-w-0 shrink-0 flex-col border-r border-border md:flex">
          <div className="flex items-center gap-2 px-2.5 py-2">
            <Skeleton className="h-7 w-16 motion-reduce:animate-none" />
            <Skeleton className="h-7 w-14 motion-reduce:animate-none" />
            <Skeleton className="h-8 flex-1 motion-reduce:animate-none" />
            <Skeleton className="h-7 w-16 motion-reduce:animate-none" />
          </div>
          <div className="flex items-center gap-4 border-b border-border px-3 py-2">
            <Skeleton className="h-4 w-10 motion-reduce:animate-none" />
            <Skeleton className="h-4 w-16 motion-reduce:animate-none" />
            <Skeleton className="h-4 w-12 motion-reduce:animate-none" />
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-hidden px-3 py-3">
            {TREE_ROWS.map((depth, index) => (
              <div
                key={index}
                className="flex items-center gap-2"
                style={{ paddingLeft: `${depth * 16}px` }}
              >
                <Skeleton className="h-4 w-4 shrink-0 motion-reduce:animate-none" />
                <Skeleton
                  className="h-3.5 max-w-full motion-reduce:animate-none"
                  style={{ width: `${110 + ((index * 53) % 120)}px` }}
                />
                <Skeleton className="ml-auto h-3 w-10 shrink-0 motion-reduce:animate-none" />
              </div>
            ))}
          </div>
        </div>
        <div className="min-w-0 flex-1 space-y-4 p-4">
          <div className="flex items-center gap-2">
            <Skeleton className="h-5 w-56 max-w-full motion-reduce:animate-none" />
            <Skeleton className="ml-auto h-7 w-20 motion-reduce:animate-none" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Skeleton className="h-5 w-24 motion-reduce:animate-none" />
            <Skeleton className="h-5 w-20 motion-reduce:animate-none" />
            <Skeleton className="h-5 w-28 motion-reduce:animate-none" />
          </div>
          <div className="flex gap-4 border-b border-border pb-2">
            <Skeleton className="h-4 w-16 motion-reduce:animate-none" />
            <Skeleton className="h-4 w-16 motion-reduce:animate-none" />
            <Skeleton className="h-4 w-20 motion-reduce:animate-none" />
          </div>
          <Skeleton className="h-28 w-full motion-reduce:animate-none" />
          <Skeleton className="h-40 w-full motion-reduce:animate-none" />
        </div>
      </div>
    </div>
  );
}
