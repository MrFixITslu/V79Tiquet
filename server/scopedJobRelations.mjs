// Parent ticket ownership does not establish the scope of legacy child rows.
export function createScopedJobRelations(db) {
  function requireScope(jobId, accountId) {
    if (typeof jobId !== 'string' || !jobId || typeof accountId !== 'string' || !accountId)
      throw new Error('Ticket and account scope required');
  }
  return {
    async getJobTags(jobId, accountId) {
      requireScope(jobId, accountId);
      return (await db.prepare("SELECT tag FROM job_tags WHERE job_id = ? AND account_id = ?").all(jobId, accountId)).map(row => row.tag);
    },
    async getJobActivityLogs(jobId, accountId) {
      requireScope(jobId, accountId);
      return db.prepare("SELECT * FROM activity_logs WHERE job_id = ? AND account_id = ? ORDER BY timestamp ASC").all(jobId, accountId);
    },
    async getJobMessages(jobId, accountId) {
      requireScope(jobId, accountId);
      return db.prepare("SELECT * FROM job_messages WHERE job_id = ? AND account_id = ? ORDER BY timestamp ASC").all(jobId, accountId);
    }
  };
}
