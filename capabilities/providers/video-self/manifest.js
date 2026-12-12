// Declaration only (see ../index.js): data, no behaviour. The implementation is ../video/own.js, run by the content service.
export default {
  id: 'video-self', title: '自己看视频',
  // A video she chose herself, in her own private time, from the list the owner keeps on the console: `feed` is what she
  // may choose from (titles and lengths, no link), `watch` names one of its numbers and starts the background job. Not
  // offered through a tool of a conversation with anybody: her own tool (companion_self `activity`,
  // capabilities/conversation/tools.js) reaches them, and only inside her own conversation (person:self).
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
  runtime: { process: 'companion-content', subprocess: true, network: 'operator-listed video sites', sandbox: 'bwrap' },
  // Which sites, and how long a video may be, are `video`'s file.
  operatorConfig: null,
  config: null,
  // The list itself and the numbers of the videos she watched are the owner's data and her own record, of no person.
  forget: { owner: 'companion-content', what: 'the job records of her own conversation; the list of videos is not part of any conversation' },
};
