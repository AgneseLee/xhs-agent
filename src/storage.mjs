// Existing SQLite files need one rebuild before deletes can return pages to disk.
export function enableAutoVacuum(db) {
  const mode = db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
  if (mode !== 1) db.exec('PRAGMA auto_vacuum = FULL');
  if (mode === 0) db.exec('VACUUM');
}
