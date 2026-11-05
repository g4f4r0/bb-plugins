export function buildRoutineEditThreadPrompt({
  name,
  projectId,
  routineId,
}: {
  name: string;
  projectId: string;
  routineId: string;
}): string {
  return `Edit the bb routine ${JSON.stringify(name)} (ID ${routineId}) in project ${projectId}. I want to `;
}
