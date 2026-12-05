/**
 * Command layer public surface. This task ships only the registry
 * infrastructure; domain actions (`token.*`, `member.*`) register themselves
 * in later tasks.
 */
export * from "./types";
export * from "./registry";
export * from "./dispatch";

import { registerAction } from "./registry";
import { createToken, listTokens, revokeToken } from "./token";

registerAction(createToken);
registerAction(listTokens);
registerAction(revokeToken);
