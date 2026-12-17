'use strict';
/**
 * Single production boundary shared by CLI, web UI and worker queues.
 * `pipeline.js` remains the sole implementation of editorial, media, voice,
 * assembly, QC and export. This adapter standardizes its input/output contract.
 */
const pipeline = require('./pipeline');

function createProject(brief = {}) {
  const input = { ...brief, requireVerifiedMedia: true };
  return pipeline.createProject(input);
}

async function run(projectId, options) {
  const before = pipeline.loadProject(projectId);
  if (!before) throw Object.assign(new Error(`Projet introuvable: ${projectId}`), { code: 'PROJECT_NOT_FOUND' });
  await pipeline.run(projectId, options);
  const project = pipeline.loadProject(projectId) || before;
  return {
    projectId: project.id,
    status: project.status,
    progress: Number(project.progress) || 0,
    step: project.step || '',
    stageHistory: canonicalStageHistory(project),
    stages: canonicalStageHistory(project),
    error: project.error || null,
    files: {
      video: project.result && project.result.video || null,
      subtitles: project.result && (project.result.srt || project.result.subtitles) || null,
      metadata: project.result && project.result.metadata || null,
      mediaVerification: project.mediaVerification && project.mediaVerification.reportPath || null,
      qualityReport: project.result && project.result.qcReport || null,
    },
    project,
  };
}

function get(projectId) { return pipeline.loadProject(projectId); }
function canonicalStageHistory(project) {
  const current = Array.isArray(project.stageHistory) ? project.stageHistory : null;
  const legacy = current || (Array.isArray(project.stages) ? project.stages
    : Array.isArray(project.history) ? project.history : []);
  return legacy.map((stage, index) => {
    if (typeof stage === 'string') return { name: stage, status: 'completed', legacy: !current, order: index };
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) {
      return { name: `legacy-stage-${index + 1}`, status: 'unknown', legacy: true, order: index };
    }
    return { ...stage, name: stage.name || stage.stage || stage.step || `legacy-stage-${index + 1}`,
      status: stage.status || (stage.endedAt || stage.completedAt ? 'completed' : 'unknown'), legacy: !current };
  });
}
function status(projectId) {
  const project = get(projectId);
  if (!project) return null;
  const stageHistory = canonicalStageHistory(project);
  return { projectId, status: project.status, progress: Number(project.progress) || 0,
    step: project.step || '', stageHistory, stages: stageHistory, error: project.error || null };
}

module.exports = { createProject, run, get, status };
