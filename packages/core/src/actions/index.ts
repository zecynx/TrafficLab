/**
 * Command layer public surface. Importing this module registers every domain
 * action, so both hosts get the same catalog by importing `./actions`.
 */
export * from "./types";
export * from "./registry";
export * from "./dispatch";

import { registerAction } from "./registry";
import { changePassword } from "./account";
import {
  disableMember,
  inviteMember,
  listMembers,
  resetMemberPassword,
  updateMember,
} from "./member";
import { createToken, listTokens, revokeToken } from "./token";
import { createLayer, deleteLayer, getLayer, listLayers } from "./layer";
import {
  archiveExperiment,
  concludeExperiment,
  createExperiment,
  deleteExperiment,
  getExperiment,
  listExperiments,
  pauseExperiment,
  resumeExperiment,
  startExperiment,
  updateExperiment,
} from "./experiment";
import { assignmentAssign, assignmentConfig, assignmentExport } from "./assignment";
import {
  createLink,
  deleteLink,
  getLink,
  listLinks,
  testLink,
  updateLink,
} from "./link";
import { configureQj, configureSb, qjFail, qjLaunch } from "./experiment-link";
import {
  attachMetric,
  createMetric,
  deleteMetric,
  detachMetric,
  getMetric,
  listMetrics,
  updateMetric,
} from "./metric";
import {
  backfillEvents,
  getWebhook,
  ingestEvents,
  setWebhook,
} from "./event";
import { reportExport, reportGet, reportRefresh, trustGet, trustSet } from "./report";
import { reportSlices } from "./report-slices";
import { opsSummary } from "./ops";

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
registerAction(startExperiment);
registerAction(pauseExperiment);
registerAction(resumeExperiment);
registerAction(concludeExperiment);
registerAction(archiveExperiment);

registerAction(assignmentConfig);
registerAction(assignmentAssign);
registerAction(assignmentExport);

registerAction(createLink);
registerAction(listLinks);
registerAction(getLink);
registerAction(updateLink);
registerAction(deleteLink);
registerAction(testLink);

registerAction(configureQj);
registerAction(configureSb);
registerAction(qjLaunch);
registerAction(qjFail);

registerAction(createMetric);
registerAction(listMetrics);
registerAction(getMetric);
registerAction(updateMetric);
registerAction(deleteMetric);
registerAction(attachMetric);
registerAction(detachMetric);

registerAction(ingestEvents);
registerAction(backfillEvents);
registerAction(setWebhook);
registerAction(getWebhook);

registerAction(inviteMember);
registerAction(listMembers);
registerAction(resetMemberPassword);
registerAction(disableMember);
registerAction(updateMember);

registerAction(changePassword);

registerAction(reportRefresh);
registerAction(reportGet);
registerAction(reportExport);
registerAction(reportSlices);
registerAction(trustGet);
registerAction(trustSet);

registerAction(opsSummary);
