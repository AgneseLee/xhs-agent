export function sortTasksByStartTime(tasks) {
  const startTime = (task) => task.type === 'reply' ? '24:00' : task.starttime;
  return [...tasks].sort((a, b) => startTime(a).localeCompare(startTime(b)));
}
