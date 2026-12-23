// Every tool the playground page registers, as one list.
//
// `page-api.ts` pairs each with its handler; a consumer that needs only the
// definitions (the embedded agent's pinned tool list) reads them here. A test
// holds the two to the same set.
import type { ToolDescriptor } from '../playground-contract.ts';
import { statusDescriptor } from './status.ts';
import { listProjectsDescriptor, readFileDescriptor, readProjectDescriptor } from './workspace.ts';
import { waitForOperationDescriptor } from './operations.ts';
import { helpDescriptor } from './help.ts';
import { createProjectDescriptor, openProjectDescriptor, selectEntryDescriptor, setCompileSettingsDescriptor, updateProjectDescriptor } from './authoring.ts';
import { compileDescriptor, diagnosticsDescriptor } from './compiler.ts';
import { getSimulationDescriptor, prepareSimulationDescriptor, driveDescriptor, resetDescriptor, readMemoryDescriptor, updateMemoryDescriptor, setMemoryPreloadDescriptor } from './simulation.ts';
import { getVerificationDescriptor, runVerificationDescriptor } from './verification.ts';
import { getSchematicDescriptor, getTopologyDescriptor, getTruthTableDescriptor, requestSchematicDescriptor, requestTruthTableDescriptor } from './inspection.ts';
import { highlightDescriptor, setModuleFaceDescriptor, setViewDescriptor, setWorkbenchSettingsDescriptor } from './workbench.ts';
import { createShareLinkDescriptor, downloadArtifactDescriptor, downloadMemoryDescriptor, exportSourceDescriptor, getTranscriptDescriptor } from './exports.ts';

export const toolDescriptors: readonly ToolDescriptor[] = [
  statusDescriptor,
  listProjectsDescriptor,
  readFileDescriptor,
  readProjectDescriptor,
  waitForOperationDescriptor,
  helpDescriptor,
  createProjectDescriptor,
  openProjectDescriptor,
  selectEntryDescriptor,
  setCompileSettingsDescriptor,
  updateProjectDescriptor,
  compileDescriptor,
  diagnosticsDescriptor,
  getSimulationDescriptor,
  prepareSimulationDescriptor,
  driveDescriptor,
  resetDescriptor,
  readMemoryDescriptor,
  updateMemoryDescriptor,
  setMemoryPreloadDescriptor,
  getVerificationDescriptor,
  runVerificationDescriptor,
  getSchematicDescriptor,
  getTopologyDescriptor,
  getTruthTableDescriptor,
  requestSchematicDescriptor,
  requestTruthTableDescriptor,
  highlightDescriptor,
  setModuleFaceDescriptor,
  setViewDescriptor,
  setWorkbenchSettingsDescriptor,
  createShareLinkDescriptor,
  downloadArtifactDescriptor,
  downloadMemoryDescriptor,
  exportSourceDescriptor,
  getTranscriptDescriptor,
];
