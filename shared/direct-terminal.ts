/** POST {pane_id, observe?} answers `{url}`: the gateway's `/ws/terminal?ticket=...`, to which the client adds cols and rows; 409 `direct_unavailable` for a pane the gateway cannot stream */
export const DIRECT_TERMINAL_PATH = "/api/terminal/direct";
/** The text frames of the gateway's `/ws/terminal` (docs/direct-terminal.md, "Wire contract"); terminal bytes go as binary frames both ways. */
export type DirectTerminalServerMessage = { type: "paint-end" } | { type: "geometry"; cols: number; rows: number } | { type: "exit"; code: number | null };
export type DirectTerminalClientMessage = { type: "reply"; data: string } | { type: "resize"; cols: number; rows: number } | { type: "ack"; bytes: number };
