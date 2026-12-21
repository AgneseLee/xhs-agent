import { taskTimes } from '../src/task-times.mjs';

export function sortTasksByStartTime(tasks) {
  const startTime = (task) => task.type === 'reply' ? '24:00' : taskTimes(task)[0];
  return [...tasks].sort((a, b) => startTime(a).localeCompare(startTime(b)));
}
