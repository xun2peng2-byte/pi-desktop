// 多端同步 IPC 契约。已保存密钥不属于状态对象，新连接码只返回给签发窗口。
export interface SyncDevice {
  id: string;
  label: string;
  created: number;
  current: boolean;
}
export interface SyncStatus {
  server: string;
  device: string;
  username?: string;
  connected: boolean;
  busy: boolean;
  auto: boolean;
  restarting: boolean;
  error: string;
  notice: string;
  lastSync?: number | null;
}
export type SyncRequest =
  | {action: "login"; server: string; device: string; username: string; password: string}
  | {action: "key"; server: string; key: string}
  | {action: "auto"; enabled: boolean}
  | {action: "createKey"; device: string; password: string}
  | {action: "revoke"; id: string; password: string}
  | {action: "devices" | "import" | "run" | "disconnect" | "logout"};
export type SyncResponse = SyncStatus & {devices?: SyncDevice[]; code?: string};
