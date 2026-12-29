// Declaration only (see ../index.js): data, no behaviour. The implementation is ../video/own.js, run by the content service.
export default {
  id: 'video-self', title: '自己看视频',
  alone: [{ does: '想看点视频时，能从关注的账号最近发的里挑一个在后台看，看完会为它醒来', tool: 'companion_content', fields: ['videos', 'watch'] }],
  // A video she chose herself, in her own private time, among what the accounts she follows posted: `feed` is what
  // she may choose from (titles and lengths, no link), `watch` names one of its numbers and starts the background job. Not
  // offered through a tool of a conversation with anybody: the companion_content of her private wake-ups
  // (capabilities/conversation/tools.js SELF_CONTENT_TOOL_SCHEMA) reaches them, and only inside her own conversation (person:self).
  actions: [
    { name: 'feed', mode: 'sync', model: false, content: { action: 'activity', fields: ['capability', 'activity', 'input'], source: 'none' } },
    { name: 'watch', mode: 'background', model: false, content: { action: 'activity', fields: ['capability', 'activity', 'input'], source: 'none' } },
  ],
  // Local work, counted as `video` is, in a row of its own. The money of the summary and of the stills are the rows
  // `video-self-note` and `video-self-frame`.
  meter: { kind: 'local', source: 'reported', unit: 'calls', units: [], spendCategory: null, perPerson: false },
  credentials: [],
  visibility: 'private',
  outputs: [{ type: 'note', derived: 'machine-note' }],
  runtime: { process: 'companion-content', subprocess: true, network: 'operator-listed video sites and one feed address', sandbox: 'bwrap' },
  // Where the videos come from; absent: she has none. Which sites, and how long a video may be, are `video`'s file.
  operatorConfig: 'operator/providers/video-feeds.json',
  config: { file: 'operator/providers/video-feeds.json', module: 'capabilities/providers/video/feeds-config.js', load: 'load' },
  // What was posted and the numbers of the videos she watched are of no person.
  forget: { owner: 'companion-content', what: 'the job records of her own conversation; what she watched is not part of any conversation' },
};
