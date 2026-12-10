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
    stages: (project.stageHistory || []).map(stage => ({ ...stage })),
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
function status(projectId) {
  const project = get(projectId);
  if (!project) return null;
  return { projectId, status: project.status, progress: Number(project.progress) || 0,
    step: project.step || '', stages: project.stages || [], error: project.error || null };
}

module.exports = { createProject, run, get, status };
