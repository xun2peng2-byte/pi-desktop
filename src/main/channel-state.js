"use strict";

function isChannelBusy(channel) {
  return !!(channel && !channel.dead && (channel.streaming || channel.promptPending));
}

function isChannelIdle(channel) {
  return !!(channel && !channel.dead && !channel.streaming && !channel.promptPending);
}

module.exports = { isChannelBusy, isChannelIdle };
