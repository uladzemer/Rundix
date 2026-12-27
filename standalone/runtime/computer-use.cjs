const prompted = new WeakMap();

function offerRecovery(deps, session, message) {
  const { item, turnId, threadId } = message.params || {};
  if (!deps.offerComputerUse || message.method !== 'item/completed' ||
      item?.type !== 'mcpToolCall' || item.server !== 'node_repl' ||
      item.tool !== 'js' || item.status !== 'failed' ||
      !threadId || threadId !== session.id || !turnId || session.turnId !== turnId ||
      session.mcpTask || session.preflight?.enabled) return;
  const missing = text => typeof text === 'string' &&
    text.includes('Computer Use native pipe is unavailable') && text.includes('(os error 2)');
  const content = item.result?.content ?? item.content;
  if (!missing(item.error?.message) &&
      !(Array.isArray(content) && content.some(part => missing(part?.text)))) return;

  const server = deps.server, owner = deps.activeConnection, connection = deps.connecting;
  const current = () => !deps.disposed && deps.connecting === connection &&
    deps.server === server && deps.activeConnection === owner &&
    deps.sessions.get(session.key) === session && session.id === threadId &&
    (session.turnId || session.lastStartedTurnId) === turnId && deps.isActive(session) && deps.trusted();
  if (prompted.get(session) === turnId || !current()) return;
  prompted.set(session, turnId);
  // Never replay a failed tool call. Its earlier actions may have succeeded.
  void deps.offerComputerUse(current).catch(() => {});
}

module.exports = { offerRecovery };
