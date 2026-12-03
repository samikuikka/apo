import {
  getFailureGroupingSettings,
  getFailureGroupingState,
} from "@/lib/failure-grouping-api";
import FailureGroupsExperience from "./experience";

export const dynamic = "force-dynamic";

export const metadata = { title: "Failure Groups" };

export default async function FailureGroupsPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  const [settings, state] = await Promise.all([
    getFailureGroupingSettings(projectId).catch(() => null),
    getFailureGroupingState(projectId).catch(() => null),
  ]);
  return (
    <FailureGroupsExperience
      projectId={projectId}
      initialSettings={settings}
      initialState={state}
    />
  );
}
