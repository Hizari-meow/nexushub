import { WS_HEARTBEAT_INTERVAL_MS } from "./index.js";

export interface WsHeartbeatWatchdogOptions {
  heartbeatIntervalMs?: number;
  maxMissedCycles?: number;
  sendPing: () => void;
  onTimeout: () => void;
}

export interface WsHeartbeatWatchdog {
  start: () => void;
  stop: () => void;
  recordActivity: () => void;
}

/**
 * Giám sát heartbeat cho WebSocket client:
 * - Gửi `ws.ping` theo chu kỳ `heartbeatIntervalMs` (mặc định 25s).
 * - Nếu quá `maxMissedCycles` (mặc định 2 chu kỳ) không nhận được bất kỳ frame/ack nào từ server,
 *   gọi `onTimeout` để client chủ động đóng socket treo và kết nối lại kèm bù seq.
 */
export function createWsHeartbeatWatchdog(
  options: WsHeartbeatWatchdogOptions,
): WsHeartbeatWatchdog {
  const intervalMs = options.heartbeatIntervalMs ?? WS_HEARTBEAT_INTERVAL_MS;
  const maxMissedCycles = options.maxMissedCycles ?? 2;
  let timer: ReturnType<typeof setInterval> | null = null;
  let missedCycles = 0;
  let stopped = false;

  return {
    start() {
      if (timer) clearInterval(timer);
      stopped = false;
      missedCycles = 0;
      timer = setInterval(() => {
        if (stopped) return;
        missedCycles += 1;
        if (missedCycles >= maxMissedCycles) {
          stopped = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          options.onTimeout();
          return;
        }
        options.sendPing();
      }, intervalMs);
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
    recordActivity() {
      missedCycles = 0;
    },
  };
}
