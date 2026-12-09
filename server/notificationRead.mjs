// Preserve existing account-wide announcement semantics and mark-all behaviour.
// Individual private notifications are visible only to their recipient.
export async function markNotificationRead(db, { id, userId, accountId }) {
  if (typeof userId !== 'string' || !userId || typeof accountId !== 'string' || !accountId)
    throw new Error('Notification recipient and account required');
  if (id) {
    return db.prepare("UPDATE notifications SET isRead = 1 WHERE id = ? AND account_id = ? AND (user_id = ? OR user_id IS NULL)").run(id, accountId, userId);
  }
  return db.prepare("UPDATE notifications SET isRead = 1 WHERE user_id = ? AND account_id = ?").run(userId, accountId);
}
