/**
 * Command layer public surface. This task ships only the registry
 * infrastructure; domain actions (`token.*`, `member.*`) register themselves
 * in later tasks.
 */
export * from "./types";
export * from "./registry";
export * from "./dispatch";

import { registerAction } from "./registry";
import {
  disableMember,
  inviteMember,
  listMembers,
  resetMemberPassword,
} from "./member";
import { createToken, listTokens, revokeToken } from "./token";
import { createLayer, deleteLayer, getLayer, listLayers } from "./layer";
import {
  createExperiment,
  deleteExperiment,
  getExperiment,
  listExperiments,
  updateExperiment,
} from "./experiment";

registerAction(createToken);
registerAction(listTokens);
registerAction(revokeToken);

registerAction(createLayer);
registerAction(listLayers);
registerAction(getLayer);
registerAction(deleteLayer);

registerAction(createExperiment);
registerAction(listExperiments);
registerAction(getExperiment);
registerAction(updateExperiment);
registerAction(deleteExperiment);

registerAction(inviteMember);
registerAction(listMembers);
registerAction(resetMemberPassword);
registerAction(disableMember);
