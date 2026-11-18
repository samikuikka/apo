// Failure Groups: the project's failed runs clustered into named modes.
// Spend contract: nothing calls a model until the project enables grouping
// with its own key and presses Refresh; the surface is advisory only.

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
