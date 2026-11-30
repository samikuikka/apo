// PROTOTYPE · throwaway route, round 3: the linked experience (see NOTES.md).
// One clickable flow over the demo fixture or the project's real runs:
// Tasks column → Suite Health decisions → task evidence → trends. Top-level
// on purpose (outside the project layout's auth guard) so it opens in any
// browser with no login; demo mode needs no session. Delete once the
// experience is judged and the winner folds into the real surfaces.

import { redirect } from "next/navigation";
import { listAgentTaskBatchRuns } from "@/lib/agent-task-api";
import { buildHealthData, listProjectTaskRuns, type TaskHealth } from "./health-data";
import { buildDemoHealth } from "./health-fixture";
import SuiteHealthExperience from "./experience";

export const dynamic = "force-dynamic";

export const metadata = { title: "Suite Health (prototype)" };

export default async function SuiteHealthPrototypePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const query = await searchParams;
  const projectId =
    typeof query.project === "string" && query.project
      ? query.project
      : "agent-demo";
  if (process.env.NODE_ENV === "production") {
    redirect(`/project/${projectId}/tasks`);
  }
  const useDemo = query.data === "demo";

  let tasks: TaskHealth[] = [];
  if (useDemo) {
    tasks = buildDemoHealth();
  } else {
    try {
      const [batchRuns, taskRuns] = await Promise.all([
        listAgentTaskBatchRuns(projectId, { page_size: 100 }).then((p) => p.data),
        listProjectTaskRuns(projectId).catch(() => []),
      ]);
      tasks = buildHealthData(batchRuns, taskRuns);
    } catch {
      tasks = [];
    }
  }

  return (
    <main className="h-svh overflow-hidden">
      {tasks.length > 0 ? (
        <SuiteHealthExperience projectId={projectId} tasks={tasks} demo={useDemo} />
      ) : (
        <div className="mx-auto max-w-6xl px-6 py-6">
          <h1 className="text-[18px] font-semibold tracking-tight">Suite Health</h1>
          <p className="mt-2 max-w-2xl text-xs text-muted-foreground">
            No task runs in this project yet. Use the Data toggle (bottom
            right) to switch to Demo and walk the linked experience.
          </p>
        </div>
      )}
    </main>
  );
}
