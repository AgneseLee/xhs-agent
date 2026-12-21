export function isEngagementType(type) {
  return type === 'search' || type === 'home';
}

export function taskTimes({ starttime, extraTimes = [] }) {
  return [starttime, ...extraTimes].sort();
}
