#!/usr/bin/env node
import path from 'node:path';
import { AuthorityClient } from '../../authority/src/client.js';
import { createLocalSpeechRunner } from '../speech/runner.js';
import { ArtifactStore } from './artifacts.js';
import { MediaService, checkContentActions, imageMime, webPages } from './service.js';
import { CONTENT_ACTIONS } from '../providers/index.js';
import { createContentServer } from './server.mjs';
import { capabilityGateway, meteredSpeech } from './client.js';
import { createContentOperator } from './operator.js';
import { createJobs } from './jobs.js';
import { forgetLive } from './forget.js';
import { createNormalizeImage } from './normalize.js';
import { createVideoProvider } from '../providers/video/provider.js';
import { createTaskProvider, taskTools } from '../providers/task/provider.js';
import { createFileReader, fileModules } from '../providers/file/reader.js';
import { load as loadConfig } from './config.js';
import { loadEmbedConfig, createLocalEmbedder } from './embed.js';

process.umask(0o077);
const startedAt = Date.now();
let server, timer, jobs, embedder;
try {
  // What this service implements must be what the capabilities declare (an operator-only action aside), or it does not start.
  checkContentActions(CONTENT_ACTIONS);
  if (process.argv.length !== 4 || process.argv[2] !== '--config' || !path.isAbsolute(process.argv[3])) throw Error('CONFIG');
  // config.js: the same checks the deploy preflight runs; an unknown key is ignored here with one line.
  const file = process.argv[3], cfg = loadConfig(file);
  const authority = new AuthorityClient(cfg.authority), gateway = capabilityGateway(cfg.gateway);
  // Conversation speech and the operator's voice test share this runner, so both are counted.
  const store = new ArtifactStore(cfg.store), speech = meteredSpeech(createLocalSpeechRunner({ configFile: cfg.speechConfigFile }), gateway.recordUsage);
  // Optional `allowRawSmallPng` (default false): with no image runtime, a small PNG goes to the vision provider as it
  // is. Only the staging fixtures write it (and take it out again: an older release refuses the key).
  const normalizeImage = createNormalizeImage({ sharpModule: cfg.sharpModule, allowRawSmallPng: cfg.allowRawSmallPng ?? false });
  const worldStatus = async () => (await authority.health()).world;
  // Background jobs keep their records beside the media files (no new configuration key: the previous release
  // reads this same content.json and ignores the file).
  // Watching a shared video. Its operator file sits beside this one (operator/providers/video.json, absent: the
  // capability is off); its cache and work directories are inside the media store's root, which the speech runner
  // may read. No new key in content.json, for the same reason as above. The operator's cookies, when there are any,
  // are operator/secrets/video-cookies.txt beside it (each job copies them into its work directory). Her own
  // videos: where they come from is operator/providers/video-feeds.json (absent: she has none), what she watched is
  // video-own.json beside the job records.
  const video = createVideoProvider({ configFile: path.join(path.dirname(file), 'providers/video.json'), cookieFile: path.join(path.dirname(file), 'secrets/video-cookies.txt'), ownFile: path.join(store.root, 'video-own.json'), feedsFile: path.join(path.dirname(file), 'providers/video-feeds.json'), cacheRoot: path.join(store.root, 'video-cache'), workRoot: path.join(store.root, 'video-work'), store, speech, summarize: gateway.summarize, describeFrame: gateway.describeFrame, jobs: () => jobs });
  video.sweep({ start: true });
  // Work handed over in a chat (capabilities/providers/task): off without bubblewrap. Its Python libraries sit beside the
  // image runtime (absent: the agent is told so).
  const task = createTaskProvider({ store, gateway: cfg.gateway, look: gateway.lookForTask, jobs: () => jobs, workRoot: path.join(store.root, 'task-work'), tools: taskTools(cfg.sharpModule), pagesOf: webPages, imageMime });
  jobs = createJobs({ file: path.join(cfg.store.root, 'jobs.json'), runners: { video: video.runner, 'video-frames': video.framesRunner, 'video-self': video.own.runner, task: task.runner }, worldStatus, usage: { reserve: capability => gateway.reserveUsage({ capability }), record: gateway.recordUsage } });
  task.sweep();
  const { summarize: _summarize, describeFrame: _describeFrame, lookForTask: _lookForTask, ...ports } = gateway;
  // The text of files people send (capabilities/providers/file). Its libraries sit beside the image runtime (absent: only
  // plain text is read); a file is copied into `file-work` while its child reads it.
  const files = createFileReader({ modules: fileModules(cfg.sharpModule), workRoot: path.join(store.root, 'file-work'), record: gateway.recordUsage });
  const media = new MediaService({ store, speech, ...ports, readFile: files.read, normalizeImage, workRoot: cfg.workRoot, jobs, activities: { video, 'video-self': video.own, task } });
  // Every request somebody is waiting for goes through the gate, so a yielding background job lets it go first.
  const service = { call: (scope, input) => jobs.gate.timely(() => media.call(scope, input)) };
  const operator = createContentOperator({ speechConfigFile: cfg.speechConfigFile, worldStatus, speechFactory: () => speech, videoStatus: () => video.status() });
  // Local embeddings for Authority's semantic recall (embed.js): operator/embed.json beside this file (absent: none).
  // A file that does not check out costs the embeddings only, never the rest of this service.
  try { const embedConfig = loadEmbedConfig(path.join(path.dirname(file), 'embed.json')); if (embedConfig) embedder = createLocalEmbedder(embedConfig); }
  catch { process.stderr.write('Embedding configuration refused; semantic recall stays off.\n'); }
  server = createContentServer({ ...cfg.control, service, worldStatus, ...(embedder ? { embedCall: texts => embedder.embed(texts) } : {}), operatorCall: (input, options) => input?.action === 'test' ? jobs.gate.timely(() => operator.call(input, options)) : operator.call(input, options),
    // With the untold list, how many videos she could choose from herself now (her wake-up's briefing says whether there are any).
    jobsCall: input => input?.action === 'pending' ? { ...jobs.control(input), ownVideos: video.own.open } : jobs.control(input), stickersCall: input => jobs.gate.timely(() => media.stickersCall(input)),
    // Forgetting, asked by Authority while the world is paused (forget.js `forgetLive`): this process's own stores. A
    // reply attachment still waiting to be picked up is dropped too. `startedAt` says which process confirmed.
    forgetCall: plan => { const counts = forgetLive(plan, { store, stickers: media.stickers, jobs, workRoot: media.workRoot }); media.replies.clear(); return { ...counts, startedAt }; } });
  await server.start();
  jobs.start();
  store.expire(); timer = setInterval(() => { try { store.expire(); jobs.sweep(); video.sweep(); task.sweep(); } catch { process.stderr.write('Media retention requires operator inspection.\n'); } }, 3600000);
  let stopping = false;
  const stop = async () => { if (stopping) return; stopping = true; clearInterval(timer); embedder?.close(); await jobs.close(); video.own.close(); await server.close(); };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void stop(); });
  process.stdout.write('Companion content service ready; file speech has no audio-device dependency.\n');
} catch (error) {
  clearInterval(timer); embedder?.close(); await jobs?.close().catch(() => {}); if (server) await server.close().catch(() => {});
  process.stderr.write(error?.code === 'MEDIA_ACTIONS_UNDECLARED' ? `Companion content service could not start. ${error.message}\n` : 'Companion content service could not start; inspect private configuration and runtime components.\n');
  process.exitCode = 1;
}
