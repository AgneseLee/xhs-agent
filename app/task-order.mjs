export function sortTasksByStartTime(tasks) {
  return [...tasks].sort((a, b) => a.starttime.localeCompare(b.starttime));
}
