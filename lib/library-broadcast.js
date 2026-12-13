'use strict';

function broadcastKey(channelId, start) {
  return channelId + '|' + Math.floor(Number(start) / 60000);
}

module.exports = { broadcastKey };
