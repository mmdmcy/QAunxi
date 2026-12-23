import path from "node:path";
import { qaunxiStateRootPath } from "../paths.ts";

export const DEFAULT_CHATGPT_TOKEN_ENV = "CHATGPT_BEARER_TOKEN";
export const DEFAULT_OPENAI_STATUS_URL = "https://status.openai.com/";
export const DEFAULT_OPENAI_STATUS_HISTORY_URL = "https://status.openai.com/history";
export function defaultCodexHistoryDir(): string {
  return path.join(qaunxiStateRootPath(), "codex", "history");
}
