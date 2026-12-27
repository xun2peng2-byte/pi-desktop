"use strict";

function isChannelBusy(channel) {
  return !!(channel && !channel.dead && (channel.streaming || channel.promptPending || channel.visionPending || channel.backgroundTasks?.length || channel.client?.busy === true));
}

function hasPendingChannelWork(channel) {
  if (!channel) return false;
  const clientPending = channel.client && channel.client.pending;
  const hasPendingRpc = !!(
    clientPending && typeof clientPending.size === "number" && clientPending.size > 0
  );
  const hasPendingBundle = !!(channel.bundleCache && channel.bundleCache.pending);
  return hasPendingRpc || hasPendingBundle || !!channel.operationTail;
}

function isChannelIdle(channel) {
  return !!(
    channel &&
    !channel.dead &&
    !channel.streaming &&
    !channel.promptPending &&
    !channel.visionPending &&
    channel.client?.busy !== true &&
    !channel.backgroundTasks?.length &&
    !hasPendingChannelWork(channel)
  );
}

module.exports = { hasPendingChannelWork, isChannelBusy, isChannelIdle };
