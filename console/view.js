// Shared UI for the standalone browser entry. Styling lives in standalone.css.
import React from 'react';
import DICTIONARIES from './dictionaries.js';
import { TOKEN_KEY, ROOM_PORT_KEY, validRoomPort, operatorRequest, personaDraft, personaPatch, personaExport, personaImport, validCards, cardTags, parseCardBundle, cardSyncPlan, cardLibraryStamp, validInbox, validWorld, validQQ, validGroups, callNamesPayload, qqPayload, wechatPayload, validWeChat, modelPayload, spendPayload, validSpend, validPeople, validMergePreview, validPortrait, validRelations, validConversations, maskAccount, validUsage, validUsageHistory, providerKeyPayload, validProviders, validInitiations, validWake, validReflection, textChange, initiationResult, validJobs, jobNotice, validStickers, stickerDataUrl, stickerWords, readStickerFile, validSpendPeople, validCeilings, WRITTEN_TYPES, validWritten, writtenExport } from './operator-client.js';
import { validRuntime, ttsBackend, speechPayload, readReferenceFile, referencePayload, voiceTestBlob } from './runtime-client.js';
const h = React.createElement;
const { useState, useRef, useEffect } = React;
const NS = 'companion.world';
const VOICE_DRAFT = { voiceId: '', label: '', language: 'ja', usageScope: 'private' };
const CARD_NEW = { title: '', tags: '', summary: '', copyFrom: '' };
const STICKER_NEW = { name: '', tags: '', description: '' };
// How many library rows the stickers card shows (and loads pictures for) at first and per "show more".
const STICKER_PAGE = 20;
// Only a display preference; never secrets or world content.
const THEME_KEY = 'companion-world:theme';
// Only a display preference: which type the memory page shows (a type name, never content).
const MEMORY_KIND_KEY = 'companion-world:memory-kind:v1';
// Type buttons always offered on the memory page's facts and records, in this order; any other type found there follows them.
const MEMORY_KINDS = ['facts', 'experiences', 'notes', 'intent'];
// Authority's default page size for GET /memory: a page with this many diaries may have older ones behind it.
const DIARY_PAGE = 50;
// The tabs of the memory page: facts and records, digests, essays (her moods and notes shown as one), diaries, her
// self-knowledge (one document a persona card) and her notes on herself made in conversation.
const MEMORY_TABS = ['facts', 'digests', 'essays', 'diary', 'selfDoc', 'selfNotes'];
const MEMORY_TAB_ICONS = { facts: 'note', digests: 'sparkles', essays: 'pin', diary: 'note', selfDoc: 'persona', selfNotes: 'memory' };
// "How to read this page": every mark, state and term the page shows, by section, each once. Each entry is the label(s) as
// the page shows them (dictionary keys, or `=text` for a literal) and the key of its one-sentence explanation. The source
// line's machine words are the badges' words (digest, extracted) or her reflection's, explained there.
const MEMORY_GUIDE = [
  ['tabs', [
    [['memoryPage.tab.facts'], 'tabFacts'], [['memoryPage.tab.digests'], 'tabDigests'], [['memoryPage.tab.essays'], 'tabEssays'],
    [['memoryPage.tab.diary'], 'tabDiary'], [['memoryPage.tab.selfDoc'], 'tabSelfDoc'], [['memoryPage.tab.selfNotes'], 'tabSelfNotes']]],
  ['marks', [
    [['memoryPanel.kind.facts'], 'facts'], [['memoryPanel.kind.experiences'], 'experiences'],
    [['memoryPanel.kind.notes'], 'notes'], [['memoryPanel.kind.intent'], 'intent'], [['memoryPanel.kind.appraisals'], 'appraisals'],
    [['memoryPage.status.active'], 'active'], [['memoryPage.status.superseded'], 'superseded'],
    [['memoryPinned'], 'pinned'], [['memoryPanel.intentStates.open', 'memoryPanel.intentStates.done', 'memoryPanel.intentStates.expired'], 'intentStates'],
    [['peoplePanel.owner'], 'owner'], [['=p-xxxxxx'], 'label'], [['memoryPanel.unowned'], 'unowned'], [['selfPanel.hers'], 'hers'], [['groups.conversation'], 'group'],
    [['memoryPanel.public'], 'public'],
    [['memoryPanel.extractedBadge'], 'extractedBadge'], [['memoryPanel.looseQuoteBadge'], 'looseQuote']]],
  ['digest', [
    [['memoryPanel.machineBadge'], 'machineBadge'], [['memoryPanel.covers', 'memoryPanel.lines'], 'covers'], [['memoryPanel.feeling'], 'feeling']]],
  ['source', [
    [['memoryPanel.role.user'], 'roleUser'], [['memoryPanel.role.assistant'], 'roleAssistant'], [['memoryPanel.role.external'], 'roleExternal'],
    [['memoryPanel.proposal.fact', 'memoryPanel.proposal.experience', 'memoryPanel.proposal.appraisal', 'memoryPanel.proposal.learning', 'memoryPanel.proposal.self', 'memoryPanel.proposal.intent'], 'proposal'],
    [['memoryPanel.sourceUnknown'], 'sourceUnknown'],
    [['memoryPanel.notedQuote'], 'notedQuote'], [['memoryPanel.showSources'], 'showSources'], [['memoryEventTime'], 'eventTime']]],
  ['diary', [
    [['diaryPanel.private'], 'private'], [['diaryPanel.open', 'diaryPanel.for'], 'open'], [['diaryPanel.card'], 'card'], [['diaryPanel.legacy'], 'legacy'],
    [['memoryPublicDraft', 'memoryPublishedDiary', 'diaryPanel.legacyPublic'], 'legacyPublic']]],
  ['self', [
    [['selfPanel.reflection'], 'reflection'], [['selfPanel.doc'], 'doc'],
    [['selfPanel.kind.wonder', 'selfPanel.kind.want', 'selfPanel.kind.view'], 'selfKinds'], [['selfPanel.taint'], 'taint'],
    [['selfPanel.current'], 'current'], [['selfPanel.locked'], 'locked']]],
];
// "她写的东西": entries a page, the first rows of each forget preview category, and how many more "show more" adds.
const WRITTEN_PAGE = 50, WRITTEN_DRAFT = { types: [], from: '', to: '', q: '', person: '', flagged: false }, FORGET_FIRST = 10, FORGET_MORE = 20;
// Data-driven navigation: three areas (the system's state; what Authority owns; her capabilities and the channels),
// each a list of pages. A new page adds one entry here and one renderer below. `key` is the G+letter shortcut.
const AREAS = ['status', 'core', 'abilities'];
const NAV = [
  { id: 'overview', area: 'status', icon: 'overview', key: 'O' },
  { id: 'quota', area: 'status', icon: 'wallet', key: 'Q' },
  { id: 'background', area: 'status', icon: 'clock', key: 'B' },
  { id: 'persona', area: 'core', icon: 'persona', key: 'P' },
  { id: 'people', area: 'core', icon: 'people', key: 'U' },
  { id: 'memory', area: 'core', icon: 'memory', key: 'M' },
  { id: 'written', area: 'core', icon: 'note', key: 'W' },
  { id: 'initiative', area: 'core', icon: 'sparkles', key: 'I' },
  { id: 'runtime', area: 'abilities', icon: 'runtime', key: 'R' },
  { id: 'channels', area: 'abilities', icon: 'channels', key: 'C' },
];
// The parameter panel (overview, folded): only settings about how she behaves that the existing operator routes read
// and write. Each row is a key under `params` in the locales (label and one sentence of what changing it does).
// The one high fuse of reaching out (an earlier release had three more; their old log entries keep their labels).
const FUSES = ['per_day'];
// Inline icon geometry (24px grid, Lucide-style strokes) so the page needs no icon font or CDN.
const circle = (cx, cy, r) => `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const rect = (x, y, w, hh, r) => `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${hh - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - hh}a${r} ${r} 0 0 1 ${r} ${-r}z`;
const ICONS = {
  overview: [rect(3, 3, 7, 9, 1), rect(14, 3, 7, 5, 1), rect(14, 12, 7, 9, 1), rect(3, 16, 7, 5, 1)],
  persona: [circle(12, 8, 5), 'M20 21a8 8 0 0 0-16 0'],
  people: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', circle(9, 7, 4), 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
  wallet: ['M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1', 'M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4'],
  channels: ['M7.9 20A9 9 0 1 0 4 16.1L2 22Z'],
  memory: ['M12 7v14', 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z'],
  runtime: ['M20 7h-9', 'M14 17H5', circle(17, 17, 3), circle(7, 7, 3)],
  search: [circle(11, 11, 8), 'm21 21-4.3-4.3'],
  command: ['M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3'],
  menu: ['M4 6h16', 'M4 12h16', 'M4 18h16'],
  x: ['M18 6 6 18', 'm6 6 12 12'],
  sun: [circle(12, 12, 4), 'M12 2v2', 'M12 20v2', 'm4.93 4.93 1.41 1.41', 'm17.66 17.66 1.41 1.41', 'M2 12h2', 'M20 12h2', 'm6.34 17.66-1.41 1.41', 'm19.07 4.93-1.41 1.41'],
  moon: ['M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z'],
  monitor: [rect(2, 3, 20, 14, 2), 'M8 21h8', 'M12 17v4'],
  refresh: ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5'],
  logout: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'm16 17 5-5-5-5', 'M21 12H9'],
  pause: [rect(6, 4, 4, 16, 1), rect(14, 4, 4, 16, 1)],
  play: ['M6 3 20 12 6 21 6 3z'],
  save: ['M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7', 'M7 3v4a1 1 0 0 0 1 1h7'],
  plus: ['M5 12h14', 'M12 5v14'],
  up: ['m5 12 7-7 7 7', 'M12 19V5'],
  down: ['M12 5v14', 'm19 12-7 7-7-7'],
  trash: ['M3 6h18', 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6', 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2', 'M10 11v6', 'M14 11v6'],
  upload: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm17 8-5-5-5 5', 'M12 3v12'],
  download: ['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'm7 10 5 5 5-5', 'M12 15V3'],
  reset: ['M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8', 'M3 3v5h5'],
  eye: ['M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0', circle(12, 12, 3)],
  check: ['M20 6 9 17l-5-5'],
  alert: ['m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3', 'M12 9v4', 'M12 17h.01'],
  info: [circle(12, 12, 10), 'M12 16v-4', 'M12 8h.01'],
  shield: ['M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z', 'm9 12 2 2 4-4'],
  volume: ['M11 4.7a.7.7 0 0 0-1.2-.5L6.4 7.6A1.4 1.4 0 0 1 5.4 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.4a1.4 1.4 0 0 1 1 .4l3.4 3.4a.7.7 0 0 0 1.2-.5z', 'M16 9a5 5 0 0 1 0 6', 'M19.36 18.36a9 9 0 0 0 0-12.72'],
  star: ['M11.5 2.3a.53.53 0 0 1 .95 0l2.31 4.68a2.1 2.1 0 0 0 1.6 1.16l5.16.76a.53.53 0 0 1 .3.9l-3.74 3.64a2.1 2.1 0 0 0-.6 1.88l.88 5.14a.53.53 0 0 1-.77.56l-4.62-2.43a2.1 2.1 0 0 0-1.97 0L6.4 21.01a.53.53 0 0 1-.77-.56l.88-5.14a2.1 2.1 0 0 0-.6-1.88L2.16 9.8a.53.53 0 0 1 .3-.9l5.16-.76a2.1 2.1 0 0 0 1.6-1.16z'],
  pin: ['M12 17v5', 'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'],
  chevron: ['m9 18 6-6-6-6'],
  cpu: [rect(4, 4, 16, 16, 2), rect(9, 9, 6, 6, 1), 'M15 2v2', 'M15 20v2', 'M2 15h2', 'M2 9h2', 'M20 15h2', 'M20 9h2', 'M9 2v2', 'M9 20v2'],
  lock: [rect(3, 11, 18, 11, 2), 'M7 11V7a5 5 0 0 1 10 0v4'],
  clock: [circle(12, 12, 10), 'M12 6v6l4 2'],
  inbox: ['M22 12h-6l-2 3h-4l-2-3H2', 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z'],
  sparkles: ['M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z'],
  note: ['M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z', 'M14 2v4a2 2 0 0 0 2 2h4', 'M10 9H8', 'M16 13H8', 'M16 17H8'],
  mic: [rect(9, 2, 6, 13, 3), 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3'],
  image: [rect(3, 3, 18, 18, 2), circle(9, 9, 2), 'm21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21'],
  video: ['m16 13 5.2 3.5a.5.5 0 0 0 .8-.4V7.9a.5.5 0 0 0-.8-.4L16 10.5', rect(2, 6, 14, 12, 2)],
};
function icon(name, className = 'bff-ic') {
  return h('svg', { className, viewBox: '0 0 24 24', 'aria-hidden': true, focusable: 'false' }, ...(ICONS[name] || []).map(d => h('path', { d })));
}
const kbd = label => h('span', { className: 'bff-kbd' }, label);
const badge = (label, tone = '', extra = null) => h('span', { className: `bff-badge ${tone}` }, extra, label);
const bytes = value => value < 1024 ? `${value} B` : value < 1024 ** 2 ? `${(value / 1024).toFixed(1)} KB` : value < 1024 ** 3 ? `${(value / 1024 ** 2).toFixed(1)} MB` : `${(value / 1024 ** 3).toFixed(2)} GB`;
const MOD = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || '') ? '⌘' : 'Ctrl';
function readTheme() { try { const value = localStorage.getItem(THEME_KEY); return value === 'light' || value === 'dark' ? value : 'system'; } catch { return 'system'; } }
function systemDark() { try { return matchMedia('(prefers-color-scheme: dark)').matches; } catch { return true; } }
export function WorldConsole({ t, standalone = false }) {
  const [token, setToken] = useState(() => { try { return sessionStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } });
  const [input, setInput] = useState('');
  const [data, setData] = useState(null);
  const [draft, setDraft] = useState(null);
  const [tab, setTab] = useState('overview');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [modelName, setModelName] = useState('deepseek-flash');
  const apiKeyInput = useRef(null);
  const [qq, setQQ] = useState(null);
  const qqCallerInput = useRef(null);
  // WeChat (null: not prepared on this host, or its bridge does not answer): only the owner's remark code is set here.
  const [wechat, setWeChat] = useState(null);
  const wechatOwnerInput = useRef(null);
  const [memory, setMemory] = useState(null);
  const [forgetPreview, setForgetPreview] = useState(null);
  const [runtimeInfo, setRuntimeInfo] = useState(null);
  const [speechDraft, setSpeechDraft] = useState(null);
  const [audioTest, setAudioTest] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [voiceDraft, setVoiceDraft] = useState(VOICE_DRAFT);
  const mounted = useRef(true);
  const generation = useRef(0);
  const locked = useRef(false);
  const requests = useRef(new Set());
  const referenceFileInput = useRef(null);
  const referenceTranscriptInput = useRef(null);
  const referenceConsentInput = useRef(null);
  const audioObjectURL = useRef(null);
  const [personaPreview, setPersonaPreview] = useState(null);
  // Shell-only state. Tests address every state and ref by its name (test-harness.mjs), so hooks may be added or moved freely.
  const [theme, setTheme] = useState(readTheme);
  const [drawer, setDrawer] = useState(false);
  const [palette, setPalette] = useState(null);
  const keyHandler = useRef(null);
  const gPressedAt = useRef(0);
  // People/spend state.
  const [people, setPeople] = useState(null);
  // Memory page filter: '' (everyone), an opaque person label, or 'none'.
  const [memoryFilter, setMemoryFilter] = useState('');
  // Consolidation status and the source lines read for single items. Never stored in the browser.
  const [consolidation, setConsolidation] = useState(null);
  const [memorySources, setMemorySources] = useState({});
  // Quota page: today's usage with spend and consolidation, the open row, its history.
  const [quota, setQuota] = useState(null);
  const [quotaOpen, setQuotaOpen] = useState(null);
  const [quotaHistory, setQuotaHistory] = useState(null);
  // Provider keys: who holds a key, the row whose clearing awaits confirmation, the key inputs.
  // A typed key lives only in its uncontrolled input until it is sent; it is never state and never read back.
  const [providers, setProviders] = useState(null);
  const [providerClear, setProviderClear] = useState(null);
  const providerInputs = useRef({});
  // Runs she was asked to start herself: the newest ones and how each ended.
  const [initiations, setInitiations] = useState(null);
  // Background jobs of the content service (GET /jobs); null until loaded or when it cannot answer.
  const [jobs, setJobs] = useState(null);
  // "The same person": which account (an index pair, never an account number) goes to which person (an opaque label).
  const [attachDraft, setAttachDraft] = useState({ account: '', target: '', confirmed: false });
  // "Merge into…": two people by their opaque labels (`from` goes, `into` stays), the preview read for them, and the
  // confirmation; and the confirmation to undo the newest merge.
  const [mergeDraft, setMergeDraft] = useState({ from: '', into: '', preview: null, confirmed: false });
  const [mergeUndo, setMergeUndo] = useState(false);
  // A person's portrait (read-only): the person chosen by opaque label and the view read for them (GET /people/portrait).
  const [portraitDraft, setPortraitDraft] = useState({ person: '', view: null });
  // A relation between two people (GET /people/relations) whose deletion awaits confirmation: its id, or null.
  const [relationDelete, setRelationDelete] = useState(null);
  // Persona cards: the library, the card in the editor (null: the current one), its title,
  // tags and summary as typed (null: unchanged), the new-card form, and the switch or deletion awaiting confirmation.
  const [cards, setCards] = useState(null);
  const [cardEdit, setCardEdit] = useState(null);
  const [cardMeta, setCardMeta] = useState(null);
  const [cardNew, setCardNew] = useState(CARD_NEW);
  const [cardConfirm, setCardConfirm] = useState(null);
  // Her sticker library on the channels page: the list (GET /stickers; null until loaded or
  // when the content service cannot answer), the pictures read so far as data URLs by hash (page state only, never
  // stored), the row being renamed, the upload form's words, the threshold as typed, and how many rows are shown.
  const [stickers, setStickers] = useState(null);
  const [stickerImages, setStickerImages] = useState({});
  const [stickerEdit, setStickerEdit] = useState(null);
  const [stickerNew, setStickerNew] = useState(STICKER_NEW);
  const [stickerThreshold, setStickerThreshold] = useState('');
  const [stickerShown, setStickerShown] = useState(STICKER_PAGE);
  const stickerFileInput = useRef(null);
  const stickerLoaded = useRef(new Set());
  // The open diary's list (who gets one; read on request), and a passcode just made for someone: shown once, kept
  // only in this page's state until the memory page is left.
  const [openDiary, setOpenDiary] = useState(null);
  const [openDiaryCode, setOpenDiaryCode] = useState(null);
  // Memory page type filter ('all' or a type), remembered for this browser tab.
  const [memoryKind, setMemoryKind] = useState(() => { try { const value = sessionStorage.getItem(MEMORY_KIND_KEY); return typeof value === 'string' && /^[a-z_]{1,32}$/.test(value) ? value : 'all'; } catch { return 'all'; } });
  // Her private wake-up (GET /initiative) and the draft of its times of day.
  const [wake, setWake] = useState(null);
  // Older pages of her moods and notes (GET /initiative?before=), and of what she read (GET /self/reflection?before=),
  // appended to the first page until it is read again: `{ moods, notes, more }` / `{ items, more }`.
  const [olderEssays, setOlderEssays] = useState(null);
  const [olderActivities, setOlderActivities] = useState(null);
  const [wakeDraft, setWakeDraft] = useState('');
  const [wakeCountDraft, setWakeCountDraft] = useState('');
  // The intent whose deletion awaits confirmation.
  const [intentConfirm, setIntentConfirm] = useState(null);
  // A timed task the owner asked to remove (the proactive page): `{ kind: 'intent' | 'self', id, entityId? }`.
  const [timedConfirm, setTimedConfirm] = useState(null);
  // A card bundle chosen for import, awaiting confirmation: what it would do to the library
  // and the stamp of the library it was previewed against.
  const [cardSync, setCardSync] = useState(null);
  // Group chat (GET /groups), the group whose enabling awaits confirmation and the draft of her other names.
  const [groups, setGroups] = useState(null);
  const [groupConfirm, setGroupConfirm] = useState(null);
  const [groupNames, setGroupNames] = useState(null);
  // What she keeps for herself (GET /self/reflection; read on request on the memory page) and the one thing of hers
  // the owner is about to remove.
  const [selfView, setSelfView] = useState(null);
  const [selfConfirm, setSelfConfirm] = useState(null);
  // Clearing her workspace awaits confirmation.
  const [workspaceConfirm, setWorkspaceConfirm] = useState(false);
  // The card bundle in the persona inbox (GET /persona/inbox): null when the inbox is off,
  // else what the route said plus, for a pending bundle, its plan against the library and the library's stamp.
  const [cardInbox, setCardInbox] = useState(null);
  // Memory page: which of its three tabs is shown, and the memory item and diary (a day or an
  // old-format diary) open in the detail pane (null: the first one in the list).
  const [memoryTab, setMemoryTab] = useState('facts');
  const [memoryPick, setMemoryPick] = useState(null);
  const [diaryPick, setDiaryPick] = useState(null);
  // The parameter panel: each row's value as typed (by row name; absent: unchanged).
  const [paramDraft, setParamDraft] = useState({});
  // "她写的东西" (GET /self/written, read when the page opens and on each query): the page read, the filters as typed
  // and the entries opened to their full text (by kind and ID). Page state only, never stored in the browser.
  const [written, setWritten] = useState(null);
  const [writtenDraft, setWrittenDraft] = useState(WRITTEN_DRAFT);
  const [writtenOpen, setWrittenOpen] = useState({});
  // The forget preview's item lists: how many rows of each category are shown (absent: the first FORGET_FIRST).
  const [forgetShown, setForgetShown] = useState({});
  function clearReferenceInputs() {
    if (referenceFileInput.current) referenceFileInput.current.value = '';
    if (referenceTranscriptInput.current) referenceTranscriptInput.current.value = '';
    if (referenceConsentInput.current) referenceConsentInput.current.checked = false;
  }
  function clearAudio() {
    if (audioObjectURL.current) URL.revokeObjectURL(audioObjectURL.current);
    audioObjectURL.current = null; setAudioTest(null);
  }
  useEffect(() => () => { if (audioObjectURL.current) URL.revokeObjectURL(audioObjectURL.current); }, []);
  useEffect(() => { if (tab !== 'runtime') { clearAudio(); clearReferenceInputs(); setConfirmRemove(false); } }, [tab]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current++; for (const controller of requests.current) controller.abort(); }; }, []);
  function forget() {
    generation.current++;
    for (const controller of requests.current) controller.abort();
    try { sessionStorage.removeItem(TOKEN_KEY); } catch {}
    if (apiKeyInput.current) apiKeyInput.current.value = '';
    for (const input of Object.values(providerInputs.current)) if (input) input.value = '';
    if (qqCallerInput.current) qqCallerInput.current.value = '';
    clearAudio(); clearReferenceInputs();
    setToken(''); setInput(''); setData(null); setDraft(null); setQQ(null); setWeChat(null); setMemory(null); setForgetPreview(null); setRuntimeInfo(null); setSpeechDraft(null); setConfirmRemove(false); setNotice('');
    setPalette(null); setDrawer(false); setPeople(null); setMemoryFilter('');
    setQuota(null); setQuotaOpen(null); setQuotaHistory(null);
    setProviders(null); setProviderClear(null);
    setInitiations(null); setJobs(null);
    setCards(null); setCardEdit(null); setCardMeta(null); setCardNew(CARD_NEW); setCardConfirm(null); setIntentConfirm(null); setCardSync(null);
    if (stickerFileInput.current) stickerFileInput.current.value = '';
    stickerLoaded.current = new Set(); setStickers(null); setStickerImages({}); setStickerEdit(null); setStickerNew(STICKER_NEW); setStickerThreshold(''); setStickerShown(STICKER_PAGE);
    setGroups(null); setGroupConfirm(null); setGroupNames(null);
    setSelfView(null); setSelfConfirm(null); setCardInbox(null);
    setMemoryTab('facts'); setMemoryPick(null); setDiaryPick(null); setParamDraft({});
    setWritten(null); setWrittenDraft(WRITTEN_DRAFT); setWrittenOpen({}); setForgetShown({});
  }
  async function request(path, payload, credential = token, query) {
    const controller = new AbortController();
    requests.current.add(controller);
    const timeout = setTimeout(() => controller.abort(), path === '/voice/test' ? 240000 : path === '/stickers/describe' ? 95000 : ['/model/test', '/stickers/upload'].includes(path) ? 60000 : 12000);
    try { return await operatorRequest({ location: window.location, token: credential, path, payload, query, signal: controller.signal, sameOrigin: standalone }); }
    finally { clearTimeout(timeout); requests.current.delete(controller); }
  }
  function describeError(caught) {
    const key = caught.code || 'network';
    // A group that could not be enabled: which condition was not met.
    if (typeof caught.reason === 'string' && Object.hasOwn(DICTIONARIES.en.groups.refused, caught.reason)) return t(`groups.refused.${caught.reason}`);
    // A merge or its undo that was refused: why (one of them is in a turn, the owner cannot go, nothing to undo).
    if (typeof caught.reason === 'string' && Object.hasOwn(DICTIONARIES.en.peoplePanel.merge.refused, caught.reason)) return t(`peoplePanel.merge.refused.${caught.reason}`);
    // Which field broke which rule, when the operator said so: "标签最多 6 个" rather than "内容不符合字段要求".
    const detail = key === 'validation_error' ? caught.detail : null;
    if (detail && Object.hasOwn(DICTIONARIES.en.errors.rules, detail.rule) && (!['maxChars', 'maxItems'].includes(detail.rule) || detail.limit)) {
      const field = Object.hasOwn(DICTIONARIES.en.errors.fields, detail.field) ? t(`errors.fields.${detail.field}`) : detail.field;
      return t('errors.fieldRule').replace('{field}', field).replace('{rule}', t(`errors.rules.${detail.rule}`).replace('{limit}', String(detail.limit)));
    }
    return t(`errors.${Object.hasOwn(DICTIONARIES.en.errors, key) ? key : 'request_failed'}`);
  }
  async function run(action) {
    if (locked.current) return;
    locked.current = true;
    const current = generation.current;
    setBusy(true); setError(''); setNotice('');
    try { await action(); }
    catch (caught) {
      if (!mounted.current || generation.current !== current) return;
      // Keep the loaded world on screen; only an authorization failure clears state.
      clearAudio(); clearReferenceInputs();
      if (caught.code === 'authorization_required') forget();
      setError(describeError(caught));
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  async function load(credential = token) {
    const current = generation.current;
    const value = await request('/world', undefined, credential);
    if (!validWorld(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    if (!mounted.current || generation.current !== current) return;
    setData(value); setDraft(personaDraft(value.persona.value)); setPersonaPreview(null); setModelName(value.model.model || 'deepseek-flash');
    // The editor now holds the persona in force, which is the current card's.
    setCardEdit(null); setCardMeta(null);
  }
  // The persona card library. It only lists: what the editor holds is not touched.
  async function loadCards(credential = token) {
    const current = generation.current, value = await request('/persona/cards', undefined, credential);
    if (!validCards(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    if (mounted.current && generation.current === current) { setCards(value); setCardConfirm(null); }
    return value;
  }
  // The persona inbox, previewed against `library` exactly like an uploaded bundle. Off, or unreadable for any reason
  // (an older Authority has no such route), it simply is not shown: the library does not depend on it.
  async function loadInbox(library, credential = token) {
    const current = generation.current, value = await request('/persona/inbox', undefined, credential).catch(() => null);
    if (!mounted.current || generation.current !== current) return;
    if (!validInbox(value) || !value.enabled) { setCardInbox(null); return; }
    let plan = null;
    if (value.state === 'pending') { try { plan = cardSyncPlan(library, parseCardBundle(value.source)); } catch { plan = null; } }
    setCardInbox({ ...value, plan, stamp: cardLibraryStamp(library) });
  }
  async function loadQQ(credential = token) {
    const current = generation.current;
    const value = await request('/qq', undefined, credential);
    if (!validQQ(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    if (!mounted.current || generation.current !== current) return;
    setQQ({ loggedIn: value.loggedIn, connected: value.connected, configured: value.configured, callerConfigured: value.callerConfigured, paused: value.paused });
  }
  async function loadWeChat(credential = token) {
    const current = generation.current, value = await request('/wechat', undefined, credential).catch(() => null);
    if (!mounted.current || generation.current !== current) return;
    setWeChat(validWeChat(value) ? value : null);
  }
  async function loadPeople(credential = token) {
    const current = generation.current;
    const [list, conversations] = [await request('/people', undefined, credential), await request('/conversations', undefined, credential)];
    if (!validPeople(list) || !validConversations(conversations)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    // The relations between two people (relations.js): the card says so when they cannot be read.
    const relations = await request('/people/relations', undefined, credential).catch(() => null);
    if (!mounted.current || generation.current !== current) return;
    setPeople({ ...list, conversations, relations: validRelations(relations) ? relations : null });
  }
  // One page of what she wrote, for the filters given (the draft as typed when the query was asked for).
  const writtenFilters = draft => ({ ...(draft.types.length ? { types: draft.types } : {}), ...(draft.from ? { from: draft.from } : {}), ...(draft.to ? { to: draft.to } : {}), ...(draft.q.trim() ? { q: draft.q.trim() } : {}), ...(draft.person ? { person: draft.person } : {}), ...(draft.flagged ? { flagged: true } : {}) });
  async function loadWritten(draft = writtenDraft, offset = 0, credential = token) {
    const current = generation.current, filters = writtenFilters(draft);
    const value = await request('/self/written', undefined, credential, { ...filters, offset, limit: WRITTEN_PAGE });
    if (!validWritten(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    if (!mounted.current || generation.current !== current) return;
    setWritten({ ...value, filters, draft }); setWrittenOpen({});
  }
  async function loadQuota(credential = token) {
    const current = generation.current, usage = await request('/usage', undefined, credential);
    if (!validUsage(usage)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    // The spend bar, the consolidation batches and spend by person have their own routes; without any of them the
    // table still shows.
    const spend = await request('/spend', undefined, credential).catch(() => null), batches = await request('/memory/consolidation', undefined, credential).catch(() => null);
    const byPerson = await request('/spend/people', undefined, credential).catch(() => null), ceilings = await request('/ceilings', undefined, credential).catch(() => null);
    // The providers' names for the rows' `provider` (without them a row shows the provider's id).
    const listed = await request('/providers', undefined, credential).catch(() => null);
    if (!mounted.current || generation.current !== current) return;
    setQuota({ usage, spend: validSpend(spend) ? spend : null, consolidation: Number.isFinite(batches?.calls) && Number.isFinite(batches?.limits?.perDay) ? batches : null,
      people: validSpendPeople(byPerson) ? byPerson : null, ceilings: validCeilings(ceilings) ? ceilings : null, providers: validProviders(listed) ? listed.providers : null });
    setQuotaHistory(null);
  }
  // Who holds a key; a gateway that cannot answer leaves the card saying so, the rest of the page still shows.
  async function loadProviders(credential = token) {
    const current = generation.current, value = await request('/providers', undefined, credential).catch(caught => { if (caught.code === 'authorization_required') throw caught; return null; });
    if (!mounted.current || generation.current !== current) return;
    setProviders(validProviders(value) ? value.providers : null); setProviderClear(null);
  }
  // The newest initiated runs; an Authority that cannot answer leaves the card saying so, the rest of the page still shows.
  async function loadInitiations(credential = token) {
    const current = generation.current, value = await request('/initiative/log', undefined, credential).catch(caught => { if (caught.code === 'authorization_required') throw caught; return null; });
    if (!mounted.current || generation.current !== current) return;
    setInitiations(validInitiations(value) ? value : null);
  }
  // Her private wake-up; an Authority that cannot answer (an older one has no such route) leaves the card saying so.
  async function loadWake(credential = token) {
    const current = generation.current, value = await request('/initiative', undefined, credential).catch(caught => { if (caught.code === 'authorization_required') throw caught; return null; });
    if (!mounted.current || generation.current !== current) return;
    setWake(validWake(value) ? value : null); setOlderEssays(null);
  }
  // Background jobs; a content service that cannot answer leaves the card saying so, the rest of the page still shows.
  async function loadJobs(credential = token) {
    const current = generation.current, value = await request('/jobs', undefined, credential).catch(caught => { if (caught.code === 'authorization_required') throw caught; return null; });
    if (!mounted.current || generation.current !== current) return;
    setJobs(validJobs(value) ? value : null);
  }
  // Her sticker library; like the jobs, a content service that cannot answer leaves the card saying so. The pictures
  // of the rows on screen are read afterwards, one at a time, without holding the page busy.
  async function loadStickers(credential = token, shown = stickerShown) {
    const current = generation.current, value = await request('/stickers', undefined, credential).catch(caught => { if (caught.code === 'authorization_required') throw caught; return null; });
    if (!mounted.current || generation.current !== current) return;
    const list = validStickers(value) ? value : null;
    setStickers(list); setStickerEdit(null);
    if (list) void loadStickerImages(list, credential, shown);
  }
  async function loadStickerImages(list, credential = token, shown = stickerShown) {
    const current = generation.current, pending = list.stickers.filter(item => item.level === 'pending'), library = list.stickers.filter(item => item.level !== 'pending').slice(0, shown);
    for (const item of [...pending.slice(0, STICKER_PAGE), ...library]) {
      if (stickerLoaded.current.has(item.hash)) continue;
      stickerLoaded.current.add(item.hash);
      let url;
      try { url = stickerDataUrl(await request('/stickers/image', undefined, credential, { hash: item.hash })); } catch { stickerLoaded.current.delete(item.hash); return; }
      if (!mounted.current || generation.current !== current) return;
      setStickerImages(images => ({ ...images, [item.hash]: url }));
    }
  }
  // Her QQ groups; an Authority that cannot answer (an older one) leaves the card saying so.
  async function loadGroups(credential = token) {
    const current = generation.current, value = await request('/groups', undefined, credential).catch(caught => { if (caught.code === 'authorization_required') throw caught; return null; });
    if (!mounted.current || generation.current !== current) return;
    setGroups(validGroups(value) ? value : null); setGroupConfirm(null); setGroupNames(null);
  }
  async function loadRuntime(credential = token) {
    const current = generation.current, value = await request('/runtime', undefined, credential);
    if (!validRuntime(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    if (!mounted.current || generation.current !== current) return;
    setRuntimeInfo(value); setSpeechDraft(value.speech.status === 'ready' ? { numThreads: value.speech.numThreads, maxTextChars: value.speech.maxTextChars } : null);
  }
  useEffect(() => { if (token) void run(async () => { await load(token); if (tab === 'runtime') await loadProviders(token); if (tab === 'runtime') await loadStickers(token); if (standalone && tab === 'runtime') await loadRuntime(token); }); }, [token]);
  useEffect(() => { if (token && tab === 'channels') void run(async () => { await loadQQ(token); await loadGroups(token); await loadWeChat(token); }); }, [token, tab]);
  useEffect(() => { if (token && tab === 'initiative') void run(async () => { await loadWake(token); await loadInitiations(token); }); }, [token, tab]);
  useEffect(() => { if (token && tab === 'background') void run(() => loadJobs(token)); }, [token, tab]);
  useEffect(() => { if (token && tab === 'people') void run(() => loadPeople(token)); }, [token, tab]);
  useEffect(() => { if (token && tab === 'persona') void run(async () => loadInbox(await loadCards(token), token)); }, [token, tab]);
  useEffect(() => { if (token && tab === 'quota') void run(() => loadQuota(token)); }, [token, tab]);
  useEffect(() => { if (token && tab === 'written') void run(() => loadWritten(writtenDraft, 0, token)); }, [token, tab]);
  useEffect(() => { if (token && tab === 'runtime') void run(async () => { await loadProviders(token); await loadStickers(token); if (standalone) await loadRuntime(token); }); }, [tab]);
  // Shell effects: theme attribute, toast lifetime, scroll reset, global shortcuts.
  useEffect(() => {
    try {
      if (theme === 'system') { document.documentElement.removeAttribute('data-theme'); localStorage.removeItem(THEME_KEY); }
      else { document.documentElement.setAttribute('data-theme', theme); localStorage.setItem(THEME_KEY, theme); }
    } catch {}
  }, [theme]);
  useEffect(() => { if (!notice) return undefined; const timer = setTimeout(() => setNotice(''), 5000); return () => clearTimeout(timer); }, [notice]);
  useEffect(() => { try { window.scrollTo(0, 0); } catch {} }, [tab]);
  useEffect(() => {
    const listener = event => keyHandler.current?.(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);
  const button = (key, onClick, extra = {}) => {
    const { icon: name, ...props } = extra;
    return h('button', { type: 'button', disabled: busy, onClick, ...props }, name ? icon(name) : null, t(key));
  };
  const text = key => h('p', { className: 'bff-muted' }, t(key));
  const alert = (tone, content, props = {}) => h('div', { className: `bff-alert ${tone}`, ...props }, icon(tone === 'info' ? 'info' : 'alert'), h('p', null, content));
  const statusLine = (label, tone) => h('p', { role: 'status', className: 'bff-row' }, badge(label, tone, h('span', { className: 'bff-dot' })));
  const cardHead = (title, ...actions) => h('div', { className: 'bff-card-head' }, title, actions.some(Boolean) ? h('div', { className: 'bff-actions' }, ...actions) : null);
  // A folded "how to read" card: under `base` in the locales a title, an intro, section headings (a section named null
  // has none) and one sentence per entry; each term is shown as the page shows it (dictionary keys, `=text` a literal).
  const guideCard = (base, sections) => h('details', { className: 'bff-card bff-guide' }, h('summary', null, icon('info'), t(`${base}.title`)), h('div', { className: 'bff-guide-body' },
    text(`${base}.intro`),
    ...sections.map(([section, entries]) => h('div', { key: section ?? 'all', className: 'bff-stack-sm' }, section ? h('h3', null, t(`${base}.section.${section}`)) : null,
      h('dl', { className: 'bff-guide-list' }, ...entries.flatMap(([keys, id]) => [h('dt', { key: `t:${id}` }, keys.map(key => key.startsWith('=') ? key.slice(1) : t(key)).join(' / ')), h('dd', { key: `d:${id}` }, t(`${base}.entry.${id}`))]))))));
  // Who a row of spend by person is: the opaque label, with the channel and the partly masked account when the People
  // page's data (already loaded) knows the person. The person ID itself is never shown.
  const personWho = (personId, label) => {
    const person = people?.people?.find(entry => entry.personId === personId), accounts = person && !person.owner ? person.actors.map(actor => `${actor.capabilityId === 'qq' ? 'QQ' : actor.capabilityId} ${maskAccount(actor.externalActorId)}`) : [];
    return accounts.length ? `${label}（${accounts.join('、')}）` : label;
  };
  const effectiveTheme = theme === 'system' ? (systemDark() ? 'dark' : 'light') : theme;
  const toggleTheme = () => setTheme(effectiveTheme === 'dark' ? 'light' : 'dark');
  function go(key) {
    if (key !== 'memory') { setMemory(null); setForgetPreview(null); setMemoryFilter(''); setMemorySources({}); setOpenDiary(null); setOpenDiaryCode(null); setIntentConfirm(null); setSelfView(null); setMemoryPick(null); setDiaryPick(null); }
    setSelfConfirm(null); setWorkspaceConfirm(false);
    if (key !== 'quota') { setQuotaOpen(null); setQuotaHistory(null); }
    if (key !== 'background') setConsolidation(null);
    if (key !== 'overview') setParamDraft({});
    if (key !== 'persona') setCardConfirm(null);
    if (key !== 'written') { setWritten(null); setWrittenOpen({}); }
    setForgetShown({});
    setTab(key); setDrawer(false);
  }
  const refreshAll = () => run(async () => { await load(); if (tab === 'runtime') await loadProviders(); if (standalone && tab === 'runtime') await loadRuntime(); if (tab === 'quota') await loadQuota(); if (tab === 'persona') await loadInbox(await loadCards()); });
  function field(key, multiline = false) {
    return h('label', { key }, h('span', null, t(key)), h(multiline ? 'textarea' : 'input', {
      name: key, value: draft[key], disabled: busy, rows: multiline ? 3 : undefined, onChange: event => setDraft({ ...draft, [key]: event.target.value }),
    }));
  }
  function time(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }
  const worldBadge = () => data.world.paused ? badge(t('paused'), 'warn', icon('pause')) : badge(t('running'), 'ok', h('span', { className: 'bff-dot pulse' }));
  // The same wording for every channel: what a bridge reports about itself, or only that it is registered.
  const channelStatus = channel => ['not_configured', 'waiting_login', 'ready', 'disconnected', 'error'].includes(channel.status) ? `qqChannelStatus.${channel.status}` : channel.status === 'available' ? 'available' : 'unknown';
  // What the channel's declaration says it can carry (capabilities/channels), when the API sends it.
  const channelFeatures = channel => channel.expression ? [...['voice', 'images', 'faces', 'split'].filter(key => channel.expression[key]).map(key => t(`channelFeatures.${key}`)), channel.friends ? t('channelFeatures.friends') : null, t(`channelFeatures.receipts.${channel.receipts === 'reliable' ? 'reliable' : 'unreliable'}`)].filter(Boolean).join(' · ') : '';
  const channelTone = channel => ['ready', 'available'].includes(channel.status) ? 'ok' : ['disconnected', 'error'].includes(channel.status) ? 'danger' : channel.status === 'waiting_login' ? 'warn' : '';
  function overview() {
    return h(React.Fragment, null,
      h('section', { className: 'bff-card bff-world-card' },
        h('div', { className: 'bff-spread' },
          h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile bff-logo' }, h('img', { src: '/icon.svg', alt: '' })),
            h('div', { className: 'bff-row' }, h('h2', null, t('title')), worldBadge())),
          button(data.world.paused ? 'resume' : 'pause', () => run(async () => {
            await request('/world/pause', { paused: !data.world.paused }); await load(); setNotice(t('saved'));
          }), { icon: data.world.paused ? 'play' : 'pause', className: data.world.paused ? 'bff-primary' : '' })),
        h('hr'),
        h('dl', { className: 'bff-kv' }, ...['worldTime', 'realTime', 'revision'].map((key, index) => h('div', { key },
          h('dt', null, t(key)), h('dd', { className: index < 2 ? '' : 'bff-mono' }, index === 0 ? time(data.world.worldNow) : index === 1 ? time(data.world.realNow) : data.world.revision)))),
        alert('info', t('pauseHint'))),
      connectivityCard(),
      spendCard(),
      roomCard(),
      paramsPanel(),
      text('snapshot'));
  }
  // Whether each part answers, from the world read alone (no request of its own): the model gateway and every channel
  // with what its bridge reports (QQ's login among them). The channels' settings and bindings are on the channels page.
  function connectivityCard() {
    const model = data.model, modelTone = model.status === 'verified' ? 'ok' : model.status === 'error' ? 'danger' : model.status === 'unconfigured' ? 'warn' : 'primary';
    return h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('connectivity.title')), button('shell.manage', () => go('channels'), { className: 'bff-ghost bff-sm', icon: 'chevron' })),
      h('div', null,
        h('div', { className: 'bff-list-row', key: 'model' }, h('span', { className: 'bff-tile' }, icon('cpu')),
          h('div', { className: 'bff-grow' }, h('div', { className: 'bff-row' }, h('strong', null, t('model')), badge(t(`modelStatus.${model.status}`), modelTone)))),
        ...data.channels.map(channel => h('div', { className: 'bff-list-row', key: channel.id }, h('span', { className: 'bff-tile' }, icon('channels')),
          h('div', { className: 'bff-grow' }, h('div', { className: 'bff-row' }, h('strong', null, channel.name || channel.id), badge(t(channelStatus(channel)), channelTone(channel))),
            h('p', { className: 'bff-small bff-muted' }, `${t(channel.enabled ? 'enabled' : 'disabled')} · ${t('boundStreams')}: ${channel.boundStreams}`))))),
      data.channels.length ? null : text('noChannels'));
  }
  // The parameter panel, folded: opening it reads her wake-up settings once (GET /initiative); the rest comes with the
  // world read. One row a parameter: the noun, the value in force, one sentence of what changing it does, and its own
  // save, which writes through the route and the checks of the card the parameter also lives on.
  function paramsPanel() {
    const spend = validSpend(data.spend) ? data.spend : null, thinking = typeof data.conversation?.chatThinking === 'boolean' ? data.conversation.chatThinking : null;
    const reach = wake?.reach, fuses = reach?.fuses && typeof reach.fuses === 'object' ? reach.fuses : null;
    const number = (value, min, max) => { const n = Number(value); if (!Number.isInteger(n) || n < min || n > max) throw Object.assign(new Error('invalid_param'), { code: 'invalid_param' }); return n; };
    // (A payload given as a function is made inside the run, so a value refused by its check shows like any error.)
    const write = (path, payload, reload) => run(async () => { await request(path, typeof payload === 'function' ? payload() : payload); await reload(); setParamDraft({}); setNotice(t('saved')); });
    const rows = [
      { id: 'dailyCap', value: spend ? `¥${spend.capYuan}` : null, input: { type: 'number', min: 0.01, max: 1000, step: 0.01 }, save: value => write('/spend/settings', () => spendPayload({ dailyCapYuan: value }), load) },
      { id: 'chatThinking', toggle: thinking, save: next => write('/conversation/settings', { chatThinking: next }, load) },
      { id: 'wake', toggle: wake ? wake.wake.enabled : null, save: next => write('/initiative/settings', { wake: { enabled: next } }, loadWake) },
      { id: 'wakeCount', value: Number.isInteger(wake?.wake?.count) ? String(wake.wake.count) : null, input: { type: 'number', min: 1, max: wake?.wake?.maxCount ?? 12, step: 1 },
        save: value => write('/initiative/settings', () => ({ wake: { count: number(value, 1, wake.wake.maxCount ?? 12) } }), loadWake) },
      // How many of those are her own time (an Authority before it sends none: unknown).
      { id: 'wakeOwnCount', value: Number.isInteger(wake?.wake?.ownCount) ? String(wake.wake.ownCount) : null, input: { type: 'number', min: 0, max: wake?.wake?.count ?? 12, step: 1 },
        save: value => write('/initiative/settings', () => ({ wake: { ownCount: number(value, 0, wake.wake.count) } }), loadWake) },
      { id: 'wakeWindow', value: typeof wake?.wake?.from === 'string' ? `${wake.wake.from}–${wake.wake.to}` : null, input: { type: 'text' }, save: value => write('/initiative/settings', () => ({ wake: wakeWindow(value) }), loadWake) },
      { id: 'reach', toggle: reach ? reach.enabled : null, save: next => write('/initiative/settings', { reach: { enabled: next } }, loadWake) },
      { id: 'recentMinutes', value: Number.isInteger(reach?.recentMinutes) ? `${reach.recentMinutes} ${t('wake.minutes')}` : null, input: { type: 'number', min: 0, max: 1440, step: 1 },
        save: value => write('/initiative/settings', () => ({ reach: { recentMinutes: number(value, 0, 1440) } }), loadWake) },
      ...FUSES.map(name => ({ id: `fuse_${name}`, value: Number.isInteger(fuses?.[name]) ? String(fuses[name]) : null, input: { type: 'number', min: 1, max: 1000, step: 1 },
        save: value => write('/initiative/settings', () => ({ reach: { fuses: { [name]: number(value, 1, 1000) } } }), loadWake) })),
      // Her night (an Authority before it sends none): the two centres, the first may be the evening before.
      { id: 'sleepWindow', value: typeof wake?.sleep?.sleepAt === 'string' ? `${wake.sleep.sleepAt}–${wake.sleep.wakeAt}` : null, input: { type: 'text' }, save: value => write('/initiative/settings', () => ({ wake: sleepWindow(value) }), loadWake) },
      // Fixed in the code, no route to change them: shown read-only, marked so, with no input.
      { id: 'reachPerWake', fixed: Number.isInteger(reach?.perWake) ? String(reach.perWake) : null },
      { id: 'activityPerDay', fixed: Number.isInteger(wake?.wake?.activityPerDay) ? String(wake.wake.activityPerDay) : null },
      { id: 'videosPerDay', fixed: Number.isInteger(wake?.wake?.videosPerDay) ? String(wake.wake.videosPerDay) : null },
      { id: 'consolidationPerDay', fixed: Number.isInteger(consolidation?.limits?.perDay) ? String(consolidation.limits.perDay) : null },
      { id: 'consolidationPerStream', fixed: Number.isInteger(consolidation?.limits?.perStreamPerDay) ? String(consolidation.limits.perStreamPerDay) : null },
    ];
    const row = item => {
      const label = t(`params.${item.id}.label`), typed = paramDraft[item.id];
      const known = item.toggle !== undefined ? item.toggle !== null : item.value !== null;
      return h('div', { key: item.id, className: 'bff-param' },
        h('div', { className: 'bff-grow' }, h('strong', null, label), h('p', { className: 'bff-small bff-muted' }, t(`params.${item.id}.hint`))),
        item.fixed !== undefined
          ? h('div', { className: 'bff-row' }, h('span', { className: 'bff-mono' }, item.fixed ?? '—'), badge(t('params.readonly'), '', icon('lock')))
          : item.toggle !== undefined
          ? h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', name: `param-${item.id}`, 'aria-label': label, checked: item.toggle === true, disabled: busy || !known, onChange: event => { const next = event.target.checked; void item.save(next); } }),
            h('span', null, known ? t(item.toggle ? 'wake.on' : 'wake.off') : '—'))
          : h('form', { className: 'bff-row', onSubmit: event => { event.preventDefault(); if (typed !== undefined && typed !== '') void item.save(typed); } },
            h('span', { className: 'bff-mono' }, known ? item.value : '—'),
            h('input', { name: `param-${item.id}`, 'aria-label': label, ...item.input, value: typed ?? '', disabled: busy || !known, onChange: event => setParamDraft({ ...paramDraft, [item.id]: event.target.value }) }),
            h('button', { type: 'submit', className: 'bff-sm', disabled: busy || !known || typed === undefined || typed === '' }, t('params.save'))));
    };
    // Opening it reads her wake-up settings and the consolidation limits once (each only if not read yet; a gateway or
    // an Authority without the consolidation route leaves those two rows at a dash).
    const open = () => run(async () => {
      if (!wake) await loadWake();
      if (!consolidation) { const value = await request('/memory/consolidation').catch(() => null); if (Number.isInteger(value?.limits?.perDay) && Number.isInteger(value.limits.perStreamPerDay) && Number.isFinite(value.calls) && Array.isArray(value.streams) && Array.isArray(value.staleDigestIds)) setConsolidation(value); }
    });
    return h('details', { className: 'bff-card bff-fold', onToggle: event => { if (event.currentTarget.open && (!wake || !consolidation)) void open(); } },
      h('summary', null, icon('runtime'), t('params.title')),
      h('div', { className: 'bff-stack-sm bff-params' }, text('params.hint'), ...rows.map(row)));
  }
  // Her room page, forwarded to this machine by open-world.mjs's SSH tunnel; only when it said on which port.
  function roomCard() {
    let port = null;
    try { port = validRoomPort(sessionStorage.getItem(ROOM_PORT_KEY)); } catch {}
    if (!port) return null;
    return h('section', { className: 'bff-card' },
      cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('monitor')), h('h2', null, t('room.title'))),
        button('room.open', () => window.open(`http://127.0.0.1:${port}/`, '_blank', 'noopener,noreferrer'), { className: 'bff-ghost bff-sm', icon: 'chevron' })),
      h('p', { className: 'bff-small bff-muted' }, t('room.hint')));
  }
  function spendCard() {
    const spend = validSpend(data.spend) ? data.spend : null;
    const head = cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('wallet')), h('h2', null, t('spend.title'))),
      spend && badge(t(`spend.tier.${spend.tier}`), spend.tier === 'exhausted' ? 'danger' : 'ok', h('span', { className: 'bff-dot' })));
    if (!spend) return h('section', { className: 'bff-card' }, head, text('spend.unavailable'));
    const yuanText = value => `¥${value.toFixed(value < 1 ? 4 : 2)}`;
    // Today's token totals; absent from a gateway that does not report them.
    const tokens = ['requests', 'cacheHit', 'cacheMiss', 'output', 'reasoning'].every(key => Number.isFinite(spend.tokens?.[key])) ? spend.tokens : null;
    const rate = value => Number.isFinite(value?.cacheHit) && Number.isFinite(value?.cacheMiss) && value.cacheHit + value.cacheMiss ? `${Math.round(value.cacheHit / (value.cacheHit + value.cacheMiss) * 1000) / 10}%` : '—';
    const titleOf = category => { const row = (Array.isArray(spend.categories) ? spend.categories : []).find(entry => entry.category === category); return row ? row.capabilities.map(item => { const label = t(`quotaPanel.rows.${item.id}`); return label === `quotaPanel.rows.${item.id}` ? item.title : label; }).join(' · ') : category; };
    // Today's hit rate by spend category, and the days before (a gateway that keeps none sends neither).
    const byCategory = tokens && spend.tokensBy && typeof spend.tokensBy === 'object' ? Object.entries(spend.tokensBy).filter(([, value]) => value && typeof value === 'object') : [];
    const days = tokens && Array.isArray(spend.history) ? spend.history.filter(entry => typeof entry?.day === 'string' && entry.tokens && typeof entry.tokens === 'object') : [];
    return h('section', { className: 'bff-card' }, head,
      h('div', { className: 'bff-spread bff-small' }, h('span', { className: 'bff-muted' }, `${t('spend.today')} ${spend.day} · ${t(`spend.window.${spend.window}`)}`), h('span', { className: 'bff-mono' }, `${yuanText(spend.spentYuan)} / ¥${spend.capYuan}`)),
      h('div', { className: `bff-progress ${spend.tier === 'exhausted' ? 'over' : ''}`, 'aria-hidden': true }, h('i', { style: { width: `${Math.min(100, Math.max(0, spend.percent))}%` } })),
      // One line per spend category the gateway reports (the capability declarations' SPEND_CATEGORIES), titled by the
      // capabilities charged to it.
      h('dl', { className: 'bff-kv' }, ...[['spend.reserved', t('spend.reserved'), yuanText(spend.reservedYuan)], ...(Array.isArray(spend.categories) ? spend.categories : []).map(row => [row.category,
        row.capabilities.map(item => { const label = t(`quotaPanel.rows.${item.id}`); return label === `quotaPanel.rows.${item.id}` ? item.title : label; }).join(' · '), yuanText(spend.byTier[row.category] ?? 0)])].map(([key, title, value]) => h('div', { key },
        h('dt', null, title), h('dd', { className: 'bff-mono' }, value)))),
      tokens && h('dl', { className: 'bff-kv' }, ...[['hitRate', tokens.cacheHit + tokens.cacheMiss ? `${Math.round(tokens.cacheHit / (tokens.cacheHit + tokens.cacheMiss) * 1000) / 10}%` : '—'], ...['cacheHit', 'cacheMiss', 'output', 'reasoning', 'requests'].map(key => [key, tokens[key].toLocaleString('en-US')])].map(([key, value]) => h('div', { key },
        h('dt', null, t(`spend.tokens.${key}`)), h('dd', { className: 'bff-mono' }, value)))),
      byCategory.length > 0 && h('p', { className: 'bff-small bff-muted' }, t('spend.tokens.byCategory')),
      byCategory.length > 0 && h('dl', { className: 'bff-kv' }, ...byCategory.map(([category, value]) => h('div', { key: category }, h('dt', null, titleOf(category)), h('dd', { className: 'bff-mono' }, rate(value))))),
      days.length > 0 && h('p', { className: 'bff-small bff-muted' }, t('spend.tokens.days')),
      days.length > 0 && h('dl', { className: 'bff-kv' }, ...[...days].reverse().map(entry => h('div', { key: entry.day }, h('dt', null, entry.day), h('dd', { className: 'bff-mono' }, rate(entry.tokens))))),
      tokens && text('spend.tokens.hint'),
      text('spend.hint'),
      // The cap is only shown here; it is changed in the parameter panel below.
      h('dl', { className: 'bff-kv' }, h('div', null, h('dt', null, t('params.dailyCap.label')), h('dd', { className: 'bff-mono' }, `¥${spend.capYuan}`))),
      text('spend.capHint'));
  }
  // Quota: the day's spend on top, then one row per capability from the gateway's usage ledger (GET /usage).
  // Rows come from the capability declarations, so a new capability shows up without a change here.
  function quotaPage() {
    if (!quota) return h('section', { className: 'bff-card' }, text('quotaPanel.pending'));
    const { usage, spend, consolidation: batches } = quota;
    const yuanText = value => `¥${value.toFixed(value < 1 ? 4 : 2)}`, number = value => value.toLocaleString('en-US');
    const duration = ms => ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${Math.round(ms / 100) / 10} s` : `${Math.round(ms / 6000) / 10} min`;
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const nowrap = { whiteSpace: 'nowrap' };
    const refusals = denied => Object.values(denied).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
    const reasons = denied => Object.entries(denied).map(([reason, n]) => `${named(`quotaPanel.reason.${reason}`, reason)} ${n}`).join(' · ');
    const amount = row => number(row.used);
    const measured = row => Object.entries(row.units).map(([unit, value]) => `${named(`quotaPanel.units.${unit}`, unit)} ${number(value)}`);
    const refused = row => [refusals(row.denied) ? `${t('quotaPanel.denied')} ${refusals(row.denied)}` : '', row.failed ? `${t('quotaPanel.failed')} ${row.failed}` : ''].filter(Boolean).join(' · ') || '—';
    const elapsed = row => !row.calls ? '—' : [`${t('quotaPanel.average')} ${duration(row.busyMs / row.calls)}`, row.kind === 'local' ? `${t('quotaPanel.total')} ${duration(row.busyMs)}` : '',
      row.kind === 'local' && row.units.audioSeconds > 0 ? `${t('quotaPanel.realtime')} ${Math.round(row.busyMs / 10 / row.units.audioSeconds) / 100}×` : ''].filter(Boolean).join(' · ');
    const extras = row => [row.id === 'consolidation' && batches ? `${t('quotaPanel.batches')} ${batches.calls} / ${batches.limits.perDay}` : '', ...measured(row)].filter(Boolean).join(' · ');
    // Who serves a row now (GET /usage `provider`), by the name the provider card gives it; this host is "local".
    const providerName = id => id === 'local' ? t('providerKeys.local') : quota.providers?.find(item => item.id === id)?.title ?? id;
    // Today's money by provider: the rows each one serves now, added up (a gateway of an older release names none).
    const byProvider = [...usage.rows.filter(row => typeof row.provider === 'string').reduce((table, row) => table.set(row.provider, { cost: (table.get(row.provider)?.cost ?? 0) + (row.kind === 'paid' ? row.costYuan : 0), paid: table.get(row.provider)?.paid || row.kind === 'paid' }), new Map())];
    function status(row) {
      // Consolidation's own batches a day (Authority's) are the one count that still stops anything.
      if (row.id === 'consolidation' && batches?.paused === 'daily') return badge(t('quotaPanel.status.limitReached'), 'warn');
      // The day's cap used up stops every capability that costs money.
      if (spend?.tier === 'exhausted' && row.kind === 'paid') return badge(t('quotaPanel.status.stopped'), 'danger');
      return row.kind === 'local' ? badge(t('quotaPanel.status.local')) : badge(t('quotaPanel.status.normal'), 'ok');
    }
    // The finished days are read once, when a row is first opened.
    const open = id => {
      if (quotaOpen === id) { setQuotaOpen(null); return; }
      setQuotaOpen(id);
      if (!quotaHistory) void run(async () => { const value = await request('/usage/history'); if (!validUsageHistory(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' }); setQuotaHistory(value); });
    };
    function detail(row) {
      const days = quotaHistory ? quotaHistory.days.slice(0, 7).filter(day => day.rows[row.id]) : null;
      return h('div', { className: 'bff-quota-detail' },
        refusals(row.denied) ? h('p', { className: 'bff-small' }, `${t('quotaPanel.deniedToday')}: ${reasons(row.denied)}`) : null,
        h('h3', null, t('quotaPanel.history')),
        !days ? text('loading') : !days.length ? text('quotaPanel.historyEmpty') : h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['day', 'usage', 'outcome', 'cost', 'time', 'refused'].map(key => h('th', { key, scope: 'col' }, t(`quotaPanel.columns.${key}`))))),
          h('tbody', null, ...days.map(day => {
            const past = { ...row, ...day.rows[row.id] };
            return h('tr', { key: day.day },
              h('td', { className: 'bff-mono' }, day.day), h('td', { className: 'bff-mono' }, [amount(past), ...measured(past)].join(' · ')),
              h('td', { className: 'bff-mono' }, `${past.ok} / ${past.failed}`), h('td', { className: 'bff-mono' }, row.kind === 'paid' ? yuanText(past.costYuan) : '—'),
              h('td', null, elapsed(past)), h('td', null, refusals(past.denied) ? reasons(past.denied) : '—'));
          })))));
    }
    const tokens = spend && ['cacheHit', 'cacheMiss'].every(key => Number.isFinite(spend.tokens?.[key])) ? spend.tokens : null;
    return h(React.Fragment, null,
      h('section', { className: 'bff-card' }, cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('wallet')), h('h2', null, t('quotaPanel.spendTitle'))),
        spend && badge(t(`spend.tier.${spend.tier}`), spend.tier === 'exhausted' ? 'danger' : 'ok', h('span', { className: 'bff-dot' })),
        button('refresh', () => run(loadQuota), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
        !spend ? text('spend.unavailable') : h(React.Fragment, null,
          h('div', { className: 'bff-spread bff-small' }, h('span', { className: 'bff-muted' }, `${t('spend.today')} ${spend.day} · ${t(`spend.window.${spend.window}`)}${tokens && tokens.cacheHit + tokens.cacheMiss ? ` · ${t('spend.tokens.hitRate')} ${Math.round(tokens.cacheHit / (tokens.cacheHit + tokens.cacheMiss) * 1000) / 10}%` : ''}`),
            h('span', { className: 'bff-mono' }, `${yuanText(spend.spentYuan)} / ¥${spend.capYuan} (${spend.percent}%)`)),
          h('div', { className: `bff-progress ${spend.tier === 'exhausted' ? 'over' : ''}`, 'aria-hidden': true }, h('i', { style: { width: `${Math.min(100, Math.max(0, spend.percent))}%` } }))),
        text('quotaPanel.spendHint')),
      h('section', { className: 'bff-card' }, h('h2', null, `${t('quotaPanel.title')} · ${usage.day}`), text('quotaPanel.hint'),
        byProvider.length > 0 && h('p', { className: 'bff-small bff-muted' }, t('quotaPanel.byProvider')),
        byProvider.length > 0 && h('dl', { className: 'bff-kv' }, ...byProvider.map(([id, { cost, paid }]) => h('div', { key: id }, h('dt', null, providerName(id)), h('dd', { className: 'bff-mono' }, paid ? yuanText(cost) : '—')))),
        h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['capability', 'kind', 'usage', 'cost', 'time', 'refused', 'status', 'more'].map(key => h('th', { key, scope: 'col' }, t(`quotaPanel.columns.${key}`))))),
          h('tbody', null, ...usage.rows.flatMap(row => [h('tr', { key: row.id },
            h('td', { style: nowrap }, h('strong', null, named(`quotaPanel.rows.${row.id}`, row.title))),
            h('td', { style: nowrap }, t(`quotaPanel.kind.${row.kind}`), typeof row.provider === 'string' && row.provider !== 'local' ? h('p', { className: 'bff-small bff-muted' }, providerName(row.provider)) : null),
            h('td', null, h('span', { className: 'bff-mono' }, `${amount(row)} ${named(`quotaPanel.unit.${row.unit}`, '')}`.trim()), extras(row) ? h('p', { className: 'bff-small bff-muted' }, extras(row)) : null),
            h('td', { className: 'bff-mono', style: nowrap }, row.kind === 'paid' ? yuanText(row.costYuan) : '—'), h('td', null, elapsed(row)), h('td', null, refused(row)),
            // The status is the quota's (the day's cap); a capability that failed today says so beside it.
            h('td', { style: nowrap }, h('div', { className: 'bff-row' }, status(row), row.failed > 0 ? badge(`${t('quotaPanel.failedToday')} ${row.failed}`, 'danger') : null)),
            h('td', { style: nowrap }, h('button', { type: 'button', className: 'bff-ghost bff-sm', disabled: busy, 'aria-expanded': quotaOpen === row.id, onClick: () => open(row.id) }, icon(quotaOpen === row.id ? 'up' : 'down'), t(quotaOpen === row.id ? 'quotaPanel.less' : 'quotaPanel.more')))),
          quotaOpen === row.id ? h('tr', { key: `${row.id}:detail` }, h('td', { colSpan: 8 }, detail(row))) : null].filter(Boolean)))))),
      peopleSpendCard(quota.people), ceilingsCard(quota.ceilings));
  }
  // Where a fixed limit cut, skipped or dropped something (GET /ceilings): the limit's name, how often today and in the
  // kept days, and when last. Read-only; no text, person or file is ever in it.
  function ceilingsCard(view) {
    const named = name => { const key = `ceilings.names.${name.replace('.', '_')}`, label = t(key); return label === key ? name : label; };
    return h('section', { className: 'bff-card' }, h('h2', null, t('ceilings.title')), text('ceilings.hint'),
      !view ? text('ceilings.unavailable') : !view.rows.length ? text('ceilings.empty') : h('div', { className: 'bff-table bff-scroll' }, h('table', null,
        h('thead', null, h('tr', null, ...['name', 'today', 'days', 'last'].map(key => h('th', { key, scope: 'col' }, t(`ceilings.columns.${key}`).replace('{days}', String(view.keptDays)))))),
        h('tbody', null, ...view.rows.map(row => h('tr', { key: row.name },
          h('td', null, named(row.name), h('p', { className: 'bff-small bff-muted bff-mono' }, row.name)), h('td', { className: 'bff-mono' }, String(row.today)),
          h('td', { className: 'bff-mono' }, String(row.days)), h('td', null, time(row.lastAt))))))));
  }
  // Today's spend by person (GET /spend/people): one row each, then what matches nobody now and the rest. Counted
  // only: nobody is stopped for their own spend. A gateway that cannot answer leaves one sentence.
  function peopleSpendCard(view) {
    const yuanText = value => `¥${value.toFixed(value < 1 ? 4 : 2)}`, nowrap = { whiteSpace: 'nowrap' };
    const row = (key, who, yuan, extra = ['']) => h('tr', { key }, h('td', null, who), h('td', { className: 'bff-mono', style: nowrap }, yuanText(yuan)), ...extra.map((value, index) => h('td', { key: index, className: 'bff-mono' }, value)));
    return h(React.Fragment, null, guideCard('quotaGuide', [[null, [[['spendPeople.restShort'], 'rest']]]]),
      h('section', { className: 'bff-card' }, h('h2', null, t('spendPeople.title')),
      !view ? text('spendPeople.unavailable') : h(React.Fragment, null,
        h('p', { className: 'bff-small bff-muted' }, `${t('spendPeople.total')} ${yuanText(view.totalYuan)} / ¥${view.capYuan}`),
        h('div', { className: 'bff-table bff-scroll' }, h('table', null,
          h('thead', null, h('tr', null, ...['who', 'yuan', 'percent'].map(key => h('th', { key, scope: 'col' }, t(`spendPeople.columns.${key}`))))),
          h('tbody', null,
            ...view.people.map(person => row(person.personId, personWho(person.personId, person.label), person.yuan, [`${person.percentOfCap}%`])),
            view.unmatchedYuan > 0 ? row('unmatched', t('spendPeople.unmatched'), view.unmatchedYuan) : null,
            row('rest', t('spendPeople.rest'), view.rest)))))));
  }
  // "The same person": an account that was admitted as someone new (a second channel of somebody already known) is
  // moved, with its private conversation, to that person. Options carry indexes and opaque labels, never an account.
  function attachCard() {
    const accounts = people.people.flatMap((person, p) => person.owner ? [] : person.actors.map((actor, i) => {
      const streams = people.conversations.filter(row => row.capabilityId === actor.capabilityId && row.personId === person.personId && row.audience === 'private');
      // Only an account that is its person's one account with one private conversation on that channel can be moved here.
      return { key: `${p}:${i}`, person, actor, streamId: person.actors.filter(other => other.capabilityId === actor.capabilityId).length === 1 && streams.length === 1 ? streams[0].streamId : null };
    }));
    if (!accounts.length || people.people.length < 2) return null;
    const chosen = accounts.find(item => item.key === attachDraft.account), targets = people.people.filter(person => person !== chosen?.person), target = targets.find(person => person.label === attachDraft.target);
    const ready = Boolean(chosen?.streamId && target && attachDraft.confirmed);
    return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.attach.title')), text('peoplePanel.attach.hint'),
      h('form', { className: 'bff-stack-sm', onSubmit: event => { event.preventDefault(); if (!ready) return; void run(async () => {
        await request('/people/attach', { capabilityId: chosen.actor.capabilityId, actorId: chosen.actor.externalActorId, streamId: chosen.streamId, personId: target.personId, move: true });
        setAttachDraft({ account: '', target: '', confirmed: false }); await loadPeople(); setNotice(t('saved'));
      }); } },
        h('label', null, h('span', null, t('peoplePanel.attach.account')), h('select', { value: attachDraft.account, disabled: busy, onChange: event => setAttachDraft({ account: event.target.value, target: '', confirmed: false }) },
          h('option', { value: '' }, '—'), ...accounts.map(item => h('option', { key: item.key, value: item.key, disabled: !item.streamId }, `${item.person.label} · ${item.actor.capabilityId} ${maskAccount(item.actor.externalActorId)}`)))),
        h('label', null, h('span', null, t('peoplePanel.attach.target')), h('select', { value: attachDraft.target, disabled: busy || !chosen, onChange: event => setAttachDraft({ ...attachDraft, target: event.target.value, confirmed: false }) },
          h('option', { value: '' }, '—'), ...targets.map(person => h('option', { key: person.label, value: person.label }, person.owner ? t('peoplePanel.owner') : person.label)))),
        h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', checked: attachDraft.confirmed, disabled: busy || !chosen || !target, onChange: event => setAttachDraft({ ...attachDraft, confirmed: event.target.checked }) }), h('span', null, t('peoplePanel.attach.confirm'))),
        h('button', { type: 'submit', disabled: busy || !ready }, t('peoplePanel.attach.save'))));
  }
  // "Merge into…": one person is the same human as another. A preview (what moves from each side, which facts of one key
  // differ, how the two settings come out) is read first; nothing is sent until it is there and confirmed. People by label.
  function mergeCard() {
    if (people.people.length < 2) return null;
    const name = person => person.owner ? t('peoplePanel.owner') : person.label;
    const froms = people.people.filter(person => !person.owner), intos = people.people.filter(person => person.label !== mergeDraft.from);
    const preview = mergeDraft.preview, ready = Boolean(preview && mergeDraft.confirmed && !preview.inTurn);
    const look = () => run(async () => {
      const value = await request('/people/merge/preview', undefined, token, { from: mergeDraft.from, into: mergeDraft.into });
      if (!validMergePreview(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
      setMergeDraft({ ...mergeDraft, preview: value, confirmed: false });
    });
    const kinds = ['facts', 'experiences', 'digests', 'notes', 'intents', 'appraisals'];
    const sideCell = side => h('td', { className: 'bff-mono' }, side);
    const shown = preview && h('div', { className: 'bff-stack-sm' },
      h('div', { className: 'bff-table' }, h('table', null,
        h('thead', null, h('tr', null, h('th', { scope: 'col' }, ''), h('th', { scope: 'col' }, name(preview.from)), h('th', { scope: 'col' }, name(preview.into)))),
        h('tbody', null,
          h('tr', { key: 'accounts' }, h('td', null, t('peoplePanel.account')), ...[preview.from, preview.into].map((side, index) => h('td', { key: index, className: 'bff-mono' }, side.actors.map(actor => `${actor.capabilityId} ${maskAccount(actor.externalActorId)}`).join(', ')))),
          ...kinds.map(kind => h('tr', { key: kind }, h('td', null, t(`peoplePanel.merge.kinds.${kind}`)), sideCell(String(preview.from.counts[kind])), sideCell(String(preview.into.counts[kind])))),
          h('tr', { key: 'diaries' }, h('td', null, t('peoplePanel.merge.diaries')), sideCell(String(preview.from.diaries)), sideCell(String(preview.into.diaries)))))),
      h('p', { className: 'bff-small' }, `${t('peoplePanel.merge.reach')}: ${t(preview.settings.reach.merged ? 'peoplePanel.merge.on' : 'peoplePanel.merge.off')} · ${t('peoplePanel.merge.openDiary')}: ${t(preview.settings.openDiary.merged ? 'peoplePanel.merge.listed' : 'peoplePanel.merge.unlisted')}`),
      // Same key, different value: both stay and are marked to be checked; nothing waits on it.
      preview.conflicts.length ? h('div', null, h('p', { className: 'bff-small' }, badge(t('peoplePanel.merge.conflict'), 'warn'), ` ${t('peoplePanel.merge.conflictsHint')}`),
        h('ul', { className: 'bff-small' }, ...preview.conflicts.map(pair => h('li', { key: `${pair.intoId}:${pair.fromId}` }, `${pair.key}: ${String(pair.fromValue ?? '')} ↔ ${String(pair.intoValue ?? '')}`)))) : text('peoplePanel.merge.noConflicts'),
      preview.inTurn ? alert('warn', t('peoplePanel.merge.refused.in_turn')) : null,
      h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', checked: mergeDraft.confirmed, disabled: busy || preview.inTurn, onChange: event => setMergeDraft({ ...mergeDraft, confirmed: event.target.checked }) }), h('span', null, t('peoplePanel.merge.confirm'))));
    return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.merge.title')), text('peoplePanel.merge.hint'),
      h('form', { className: 'bff-stack-sm', onSubmit: event => { event.preventDefault(); if (!ready) return; void run(async () => {
        await request('/people/merge', { from: mergeDraft.from, into: mergeDraft.into });
        setMergeDraft({ from: '', into: '', preview: null, confirmed: false }); await loadPeople(); setNotice(t('peoplePanel.merge.done'));
      }); } },
        h('label', null, h('span', null, t('peoplePanel.merge.from')), h('select', { value: mergeDraft.from, disabled: busy, onChange: event => setMergeDraft({ from: event.target.value, into: '', preview: null, confirmed: false }) },
          h('option', { value: '' }, '—'), ...froms.map(person => h('option', { key: person.label, value: person.label }, person.label)))),
        h('label', null, h('span', null, t('peoplePanel.merge.into')), h('select', { value: mergeDraft.into, disabled: busy || !mergeDraft.from, onChange: event => setMergeDraft({ ...mergeDraft, into: event.target.value, preview: null, confirmed: false }) },
          h('option', { value: '' }, '—'), ...intos.map(person => h('option', { key: person.label, value: person.label }, name(person))))),
        button('peoplePanel.merge.preview', look, { className: 'bff-ghost bff-sm', icon: 'eye', disabled: busy || !mergeDraft.from || !mergeDraft.into }),
        shown,
        h('button', { type: 'submit', disabled: busy || !ready }, t('peoplePanel.merge.save'))));
  }
  // "Portrait": what consolidation wrote of one person, read-only. Each sentence with what it rests on
  // (a fact the person said, a digest of their chats, or gone); a sentence whose material is gone is not shown to her.
  // It enters only that person's own private conversation. The versions it replaced are listed too.
  function portraitCard() {
    if (!people.people.length) return null;
    const name = person => person.owner ? t('peoplePanel.owner') : person.label;
    const view = portraitDraft.view && portraitDraft.view.person === portraitDraft.person ? portraitDraft.view : null;
    const look = () => run(async () => {
      const value = await request('/people/portrait', undefined, token, { person: portraitDraft.person });
      if (!validPortrait(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
      setPortraitDraft({ person: portraitDraft.person, view: value });
    });
    const source = item => item.kind === 'fact' ? `${t('peoplePanel.portrait.fact')} ${item.key}: ${item.value}`
      : item.kind === 'relation' ? `${t('peoplePanel.portrait.relation')} ${item.text}`
      : item.kind === 'digest' ? `${t('peoplePanel.portrait.digest')}${item.date ? ` ${item.date}` : ''} ${item.summary}` : t('peoplePanel.portrait.gone');
    const shown = view && h('div', { className: 'bff-stack-sm' },
      view.locked ? h('p', { className: 'bff-small bff-muted' }, t('peoplePanel.portrait.locked')) : null,
      view.current ? h('ol', { className: 'bff-small' }, ...view.current.sentences.map((sentence, index) => h('li', { key: index },
        h('span', null, sentence.text), sentence.shown ? null : h(React.Fragment, null, ' ', badge(t('peoplePanel.portrait.hidden'), 'warn')),
        h('ul', { className: 'bff-muted' }, ...sentence.sources.map(item => h('li', { key: item.id }, source(item))))))) : text('peoplePanel.portrait.none'),
      view.current ? h('p', { className: 'bff-small bff-muted' }, `${t('peoplePanel.portrait.day')} ${view.current.day ?? '—'}`) : null,
      view.versions.length ? h('details', null, h('summary', null, `${t('peoplePanel.portrait.versions')} (${view.versions.length})`),
        h('ul', { className: 'bff-small' }, ...view.versions.map(item => h('li', { key: item.id }, `${item.day ?? '—'} · ${item.text}`)))) : null);
    return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.portrait.title')), text('peoplePanel.portrait.hint'),
      h('div', { className: 'bff-stack-sm' },
        h('label', null, h('span', null, t('peoplePanel.person')), h('select', { value: portraitDraft.person, disabled: busy, onChange: event => setPortraitDraft({ person: event.target.value, view: null }) },
          h('option', { value: '' }, '—'), ...people.people.map(person => h('option', { key: person.label, value: person.label }, name(person))))),
        button('peoplePanel.portrait.read', look, { className: 'bff-ghost bff-sm', icon: 'eye', disabled: busy || !portraitDraft.person }),
        shown));
  }
  // "Relations": what the memory worker found at night between two people who both talk with her, when each one's own
  // words matched. Listed by opaque label, the relation each way and the day; no name. The owner may delete one (both
  // sides go, after a confirmation); nothing can be written or edited here.
  function relationsCard() {
    const view = people.relations, name = (label, owner) => owner ? t('peoplePanel.owner') : label;
    if (!view) return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.relations.title')), text('peoplePanel.relations.unavailable'));
    const last = view.state.last;
    return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.relations.title')), text('peoplePanel.relations.hint'),
      h('p', { className: 'bff-small bff-muted' }, last ? `${t('peoplePanel.relations.last')} ${view.state.lastDay ?? '—'} · ${t('peoplePanel.relations.written')} ${last.written}${Object.keys(last.rejected ?? {}).length ? ` · ${t('peoplePanel.relations.rejected')} ${Object.entries(last.rejected).map(([code, count]) => `${code} ${count}`).join(', ')}` : ''}` : t('peoplePanel.relations.neverRun')),
      view.relations.length ? h('div', { className: 'bff-table' }, h('table', null,
        h('thead', null, h('tr', null, ...['a', 'relation', 'b', 'day', 'actions'].map(key => h('th', { key, scope: 'col' }, t(`peoplePanel.relations.columns.${key}`))))),
        h('tbody', null, ...view.relations.map(item => h('tr', { key: item.id },
          h('td', { className: 'bff-mono' }, name(item.a, item.aOwner)),
          h('td', null, `${item.relation} / ${item.inverse}`, item.shown ? null : h(React.Fragment, null, ' ', badge(t('peoplePanel.relations.hidden'), 'warn'))),
          h('td', { className: 'bff-mono' }, name(item.b, item.bOwner)),
          h('td', { className: 'bff-mono' }, item.day ?? '—'),
          h('td', null, relationDelete === item.id
            ? h(React.Fragment, null, button('peoplePanel.relations.confirm', () => run(async () => {
              await request('/people/relations/delete', { id: item.id });
              setRelationDelete(null); await loadPeople(); setNotice(t('peoplePanel.relations.deleted'));
            }), { className: 'bff-danger-ghost bff-sm', disabled: busy }), ' ', button('peoplePanel.relations.cancel', () => setRelationDelete(null), { className: 'bff-ghost bff-sm', disabled: busy }))
            : button('peoplePanel.relations.delete', () => setRelationDelete(item.id), { className: 'bff-danger-ghost bff-sm', icon: 'trash', disabled: busy }))))))) : text('peoplePanel.relations.none'));
  }
  // The newest merge, while it can still be undone: who went into whom, and the undo (confirmed first). One that a forget
  // made final (its backups were deleted) only says so.
  function mergeUndoCard() {
    const last = Array.isArray(people.merges) ? people.merges[0] : null;
    const who = last ? `${time(last.at)} · ${last.from} → ${last.intoOwner ? t('peoplePanel.owner') : last.into}` : '';
    if (last && !last.undoable && !last.undoneAt && last.forgottenAt) return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.merge.undoTitle')),
      h('p', { className: 'bff-small' }, who), text('peoplePanel.merge.final'));
    if (!last?.undoable) return null;
    return h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.merge.undoTitle')),
      h('p', { className: 'bff-small' }, `${time(last.at)} · ${last.from} → ${last.intoOwner ? t('peoplePanel.owner') : last.into}${last.conflicts ? ` · ${t('peoplePanel.merge.conflict')} ${last.conflicts}` : ''}`),
      text('peoplePanel.merge.undoHint'),
      h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', checked: mergeUndo, disabled: busy, onChange: event => setMergeUndo(event.target.checked) }), h('span', null, t('peoplePanel.merge.undoConfirm'))),
      button('peoplePanel.merge.undo', () => run(async () => {
        await request('/people/merge/undo', { id: last.id });
        setMergeUndo(false); await loadPeople(); setNotice(t('peoplePanel.merge.undone'));
      }), { className: 'bff-danger-ghost bff-sm', disabled: busy || !mergeUndo }));
  }
  function peoplePage() {
    if (!people) return h('section', { className: 'bff-card' }, text('peoplePanel.pending'));
    const labels = Object.fromEntries(people.people.map(person => [person.personId, person]));
    const who = personId => labels[personId]?.owner ? badge(t('peoplePanel.owner'), 'primary', icon('star')) : h('code', null, labels[personId]?.label ?? '—');
    return h(React.Fragment, null,
      mergeUndoCard(),
      h('section', { className: 'bff-card' }, cardHead(h('div', null, h('h2', null, t('peoplePanel.title')), text('peoplePanel.hint')),
        button('refresh', () => run(loadPeople), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
        h('p', { className: 'bff-small bff-muted' }, `${t('peoplePanel.admitted')}: ${people.admitted} / ${people.limit}`, people.qq && Number.isFinite(people.qq.friends) ? ` · ${t('peoplePanel.friends')}: ${people.qq.friends}` : ''),
        people.people.length ? h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['peoplePanel.person', 'peoplePanel.account', 'peoplePanel.conversations'].map(key => h('th', { key, scope: 'col' }, t(key))))),
          h('tbody', null, ...people.people.map(person => h('tr', { key: person.label },
            h('td', null, who(person.personId)), h('td', { className: 'bff-mono' }, person.actors.map(actor => `${actor.capabilityId} ${maskAccount(actor.externalActorId)}`).join(', ')), h('td', { className: 'bff-mono' }, String(person.conversations))))))) : h('div', { className: 'bff-empty' }, icon('people'), h('p', null, t('peoplePanel.empty')))),
      portraitCard(),
      relationsCard(),
      attachCard(),
      mergeCard(),
      h('section', { className: 'bff-card' }, h('h2', null, t('peoplePanel.conversationsTitle')), text('peoplePanel.conversationsHint'),
        people.conversations.length ? h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['peoplePanel.person', 'source', 'audience', 'peoplePanel.messages', 'peoplePanel.lastActive', 'peoplePanel.epoch'].map(key => h('th', { key, scope: 'col' }, t(key))))),
          h('tbody', null, ...people.conversations.map((conversation, index) => h('tr', { key: `${conversation.capabilityId}:${index}` },
            // A group conversation is nobody's: it says so instead of a person.
            h('td', null, conversation.group ? badge(t('groups.conversation'), conversation.enabled ? 'ok' : 'warn') : who(conversation.personId)), h('td', null, conversation.capabilityId), h('td', null, conversation.audience),
            h('td', { className: 'bff-mono' }, String(conversation.messages)), h('td', null, conversation.lastAt ? time(conversation.lastAt) : '—'), h('td', { className: 'bff-mono' }, String(conversation.memoryEpoch))))))) : text('noBindings')));
  }
  function persona() {
    // With the library read, the editor holds one card (the current one unless another was picked); without it
    // (an Authority that has no cards, or a failed read) it edits the persona in force as before.
    const editing = cards ? cards.cards.find(card => card.id === cardEdit) || cards.cards.find(card => card.current) : null;
    const base = !editing || editing.current ? data.persona.value : editing.persona;
    // Title, tags (one line) and summary only describe the card for picking it here; they are no part of the persona.
    const kept = editing ? { title: editing.title, tags: editing.tags.join('、'), summary: editing.summary } : null;
    const meta = cardMeta ?? kept, metaDirty = Boolean(editing) && JSON.stringify(meta) !== JSON.stringify(kept);
    const dirty = JSON.stringify(draft) !== JSON.stringify(personaDraft(base)) || metaDirty;
    const editCard = card => { setCardEdit(card.id); setCardMeta(null); setDraft(personaDraft(card.current ? data.persona.value : card.persona)); setPersonaPreview(null); };
    const save = () => run(async () => {
      if (!editing) { await request('/persona', { patch: personaPatch(draft) }); await load(); }
      else {
        await request('/persona/cards/update', { id: editing.id, patch: personaPatch(draft), ...(metaDirty ? { title: meta.title, tags: cardTags(meta.tags), summary: meta.summary } : {}), ...(editing.current ? { expectedRevision: data.persona.revision } : {}) });
        if (editing.current) await load();
        const saved = (await loadCards()).cards.find(card => card.id === editing.id);
        if (saved && !saved.current) editCard(saved);
      }
      setNotice(t('saved'));
    });
    return h(React.Fragment, null,
    cards && personaCards(editing, dirty, editCard),
    h('form', { id: 'bff-card-editor', className: 'bff-stack', onSubmit: event => { event.preventDefault(); void save(); } },
    h('div', { className: 'bff-persona' },
      h('div', { className: 'bff-stack' },
        h('section', { className: 'bff-card' }, cardHead(h('div', null, h('h2', null, editing ? editing.title : t('persona')), editing && h('p', { className: 'bff-small bff-muted' }, `${t('cardsPanel.updated')} ${editing.updatedAt ? time(editing.updatedAt) : '—'}`), text('arrayHint'))),
          editing && h('div', { className: 'bff-form-grid' },
            h('label', null, h('span', null, t('cardsPanel.cardTitle')), h('input', { name: 'cardTitle', value: meta.title, required: true, maxLength: 40, disabled: busy, onChange: event => setCardMeta({ ...meta, title: event.target.value }) })),
            h('label', null, h('span', null, t('cardsPanel.tags')), h('input', { name: 'cardTags', value: meta.tags, maxLength: 90, placeholder: t('cardsPanel.tagsHint'), disabled: busy, onChange: event => setCardMeta({ ...meta, tags: event.target.value }) }))),
          editing && h('label', null, h('span', null, t('cardsPanel.summary')), h('input', { name: 'cardSummary', value: meta.summary, maxLength: 60, placeholder: t('cardsPanel.summaryHint'), disabled: busy, onChange: event => setCardMeta({ ...meta, summary: event.target.value }) })),
          editing && alert('info', t(editing.current ? 'cardsPanel.editingCurrent' : 'cardsPanel.editingOther')),
          h('div', { className: 'bff-form-grid' }, field('name')),
          field('identity', true),
          h('div', { className: 'bff-form-grid' }, ...['traits', 'speechStyle', 'boundaries', 'principles'].map(key => field(key, true)))),
        personaExamples()),
      h('div', { className: 'bff-stack bff-sticky' }, personaPreviewCard(), personaFiles())),
    h('div', { className: 'bff-savebar' },
      dirty ? badge(t('personaPanel.unsaved'), 'warn', h('span', { className: 'bff-dot' })) : null,
      // The same words as the alert at the top of the page, where the save button is (the page is long).
      error ? badge(error, 'danger bff-savebar-error', icon('alert')) : null,
      h('p', { className: 'bff-grow' }, t('conflictHint')),
      button('discard', () => { setDraft(personaDraft(base)); setCardMeta(null); }, { className: 'bff-ghost' }),
      h('button', { type: 'submit', disabled: busy }, icon('save'), t('save')))),
    cardConfirm && cardConfirmation(),
    cardSync && cardSyncConfirmation());
  }
  // The card library: every card, which one is current and which one the editor holds; a new card is a copy of an
  // existing one or the built-in default persona. Picking another card would drop unsaved edits, so it waits for them.
  function personaCards(editing, dirty, editCard) {
    const create = () => run(async () => {
      const value = await request('/persona/cards', { title: cardNew.title, tags: cardTags(cardNew.tags), summary: cardNew.summary, ...(cardNew.copyFrom ? { copyFrom: cardNew.copyFrom } : {}) });
      if (!validCards(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
      setCards(value); setCardNew(CARD_NEW);
      const made = value.cards.find(card => card.id === value.id);
      if (made) editCard(made);
      setNotice(t('cardsPanel.created'));
    });
    const full = Number.isFinite(cards.limit) && cards.cards.length >= cards.limit;
    return h('section', { className: 'bff-card' },
      cardHead(h('div', null, h('h2', null, t('cardsPanel.title'), ' ', badge(Number.isFinite(cards.limit) ? `${cards.cards.length} / ${cards.limit}` : String(cards.cards.length))), text('cardsPanel.hint'))),
      ...cards.cards.map(card => h('div', { className: 'bff-list-row', key: card.id },
        h('div', { className: 'bff-grow' },
          h('div', { className: 'bff-row' }, h('strong', null, card.title), card.current ? badge(t('cardsPanel.current'), 'ok', icon('check')) : null, card.id === editing.id ? badge(t('cardsPanel.editing'), 'primary') : null),
          card.tags.length ? h('div', { className: 'bff-row', style: { flexWrap: 'wrap', gap: '4px', margin: '4px 0' } }, ...card.tags.map(tag => h('span', { key: tag }, badge(tag)))) : null,
          card.summary ? h('div', { className: 'bff-small' }, card.summary) : null,
          h('div', { className: 'bff-small bff-muted' }, `${t('name')}: ${card.current ? data.persona.value.name : card.persona.name}`, ` · ${t('cardsPanel.updated')} ${card.updatedAt ? time(card.updatedAt) : '—'}`)),
        h('div', { className: 'bff-actions' },
          // The editor is below the list: bring it into view (a library of several cards is taller than the window).
          button('cardsPanel.edit', () => { editCard(card); try { document.getElementById('bff-card-editor').scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {} }, { disabled: busy || dirty || card.id === editing.id, className: 'bff-ghost bff-sm' }),
          !card.current && button('cardsPanel.activate', () => setCardConfirm({ kind: 'activate', id: card.id }), { disabled: busy || dirty, className: 'bff-sm', icon: 'check' }),
          !card.current && button('cardsPanel.delete', () => setCardConfirm({ kind: 'delete', id: card.id }), { disabled: busy || dirty, className: 'bff-danger-ghost bff-sm', icon: 'trash' })))),
      dirty && alert('warn', t('cardsPanel.dirtyHint')),
      h('form', { onSubmit: event => { event.preventDefault(); void create(); } },
        h('div', { className: 'bff-form-grid' },
          h('label', null, h('span', null, t('cardsPanel.newTitle')), h('input', { name: 'newCardTitle', value: cardNew.title, required: true, maxLength: 40, disabled: busy || dirty || full, onChange: event => setCardNew({ ...cardNew, title: event.target.value }) })),
          h('label', null, h('span', null, t('cardsPanel.tags')), h('input', { name: 'newCardTags', value: cardNew.tags, maxLength: 90, placeholder: t('cardsPanel.tagsHint'), disabled: busy || dirty || full, onChange: event => setCardNew({ ...cardNew, tags: event.target.value }) })),
          h('label', null, h('span', null, t('cardsPanel.summary')), h('input', { name: 'newCardSummary', value: cardNew.summary, maxLength: 60, placeholder: t('cardsPanel.summaryHint'), disabled: busy || dirty || full, onChange: event => setCardNew({ ...cardNew, summary: event.target.value }) })),
          h('label', null, h('span', null, t('cardsPanel.source')), h('select', { name: 'newCardSource', value: cardNew.copyFrom, disabled: busy || dirty || full, onChange: event => setCardNew({ ...cardNew, copyFrom: event.target.value }) },
            h('option', { value: '' }, t('cardsPanel.blank')), ...cards.cards.map(card => h('option', { key: card.id, value: card.id }, `${t('cardsPanel.copyOf')} ${card.title}`))))),
        full && text('cardsPanel.full'),
        h('button', { type: 'submit', disabled: busy || dirty || full || !cardNew.title.trim() }, icon('plus'), t('cardsPanel.create'))),
      h('div', { className: 'bff-stack' }, text('cardsPanel.syncHint'),
        h('div', { className: 'bff-actions' },
          h('label', { className: 'bff-file-btn' }, icon('upload'), h('span', null, t('cardsPanel.syncImport')), h('input', { type: 'file', name: 'bundleFile', className: 'bff-sr-only', accept: 'application/json,.json', disabled: busy || dirty, onChange: event => { void chooseBundle(event); } })))),
      cardInbox && cardInboxBlock(dirty));
  }
  // The card bundle in the persona inbox (deploy/persona/README.md): where it came from, the file's time, the same
  // preview as an uploaded bundle and one confirmation. Nothing is imported without it.
  function cardInboxBlock(dirty) {
    const inbox = cardInbox;
    if (inbox.state === 'none') return null;
    if (inbox.state === 'imported') return h('p', { className: 'bff-small bff-muted' }, t('cardsPanel.inboxImported').replace('{time}', time(inbox.importedAt)));
    if (inbox.state !== 'pending' || !inbox.plan) return alert('warn', t('cardsPanel.inboxInvalid'));
    return h('div', { className: 'bff-stack' },
      h('h3', null, t('cardsPanel.inboxTitle')),
      h('div', { className: 'bff-small bff-muted' }, `${t('cardsPanel.inboxSource')} · ${t('cardsPanel.inboxTime')} ${time(inbox.mtime)}`),
      ...cardSyncBody(inbox.plan),
      h('div', { className: 'bff-actions' },
        button('cardsPanel.syncConfirm', () => applyCardSync({ ...inbox.plan, stamp: inbox.stamp }, inbox.sha256), { icon: 'check', disabled: busy || dirty || Boolean(inbox.plan.blocked) })));
  }
  // A card bundle: read and checked here, compared with the library by title, and shown for confirmation.
  async function chooseBundle(event) {
    const file = event.target.files?.[0]; event.target.value = '';
    if (!file || !cards) return;
    setError(''); setNotice('');
    try {
      if (file.size > 1048576) throw new Error('too large');
      const plan = cardSyncPlan(cards, parseCardBundle(await file.text()));
      setCardSync({ ...plan, stamp: cardLibraryStamp(cards) });
    } catch { setCardSync(null); setError(t('cardsPanel.syncInvalid')); }
  }
  // Writes a previewed bundle card by card through the library operations, only if the library is still what was
  // previewed. A bundle from the persona inbox (`inbox`: its sha256) must also still be the file there, is recorded
  // as imported once every card is written (so it is not offered again), and may be confirmed with nothing to write.
  const applyCardSync = (sync, inbox) => run(async () => {
    const fresh = await loadCards(), writes = sync.items.filter(item => item.action !== 'same');
    if (cardLibraryStamp(fresh) !== sync.stamp) { setCardSync(null); setError(t('cardsPanel.syncStale')); if (inbox) await loadInbox(fresh); return; }
    if (inbox) {
      const now = await request('/persona/inbox');
      if (!validInbox(now) || now.state !== 'pending' || now.sha256 !== inbox) { setError(t('cardsPanel.inboxChanged')); await loadInbox(fresh); return; }
    }
    let done = 0, library = fresh;
    try {
      for (const item of writes) {
        if (item.action === 'create') {
          const made = await request('/persona/cards', { title: item.card.title, tags: item.card.tags, summary: item.card.summary });
          await request('/persona/cards/update', { id: made.id, patch: item.card.persona });
        } else {
          const patch = Object.fromEntries(item.changed.filter(key => Object.hasOwn(item.card.persona, key)).map(key => [key, item.card.persona[key]]));
          await request('/persona/cards/update', { id: item.id, ...(item.changed.includes('tags') ? { tags: item.card.tags } : {}), ...(item.changed.includes('summary') ? { summary: item.card.summary } : {}),
            ...(Object.keys(patch).length ? { patch } : {}), ...(item.current ? { expectedRevision: fresh.personaRevision } : {}) });
        }
        done++;
      }
    } finally {
      setCardSync(null);
      // The editor goes back to the current card: what it held may have just been rewritten.
      await load(); library = await loadCards();
      if (done < writes.length) {
        setNotice(t('cardsPanel.syncPartial').replace('{done}', String(done)).replace('{total}', String(writes.length)));
        if (inbox) await loadInbox(library);
      }
    }
    if (inbox) {
      try { await request('/persona/inbox/confirm', { sha256: inbox }); }
      finally { await loadInbox(library); }
    }
    setNotice(t('cardsPanel.synced').replace('{count}', String(done)));
  });
  // What a bundle would do to the library, card by card: the same preview for an uploaded bundle and an inbox one.
  function cardSyncBody(sync) {
    const writes = sync.items.filter(item => item.action !== 'same'), label = key => t(`errors.fields.${key}`);
    const kind = { create: ['cardsPanel.syncCreate', 'primary'], update: ['cardsPanel.syncUpdate', 'warn'], same: ['cardsPanel.syncSame', ''] };
    return [
      ...sync.items.map(item => h('div', { key: item.title, className: 'bff-list-row' },
        h('div', { className: 'bff-grow' },
          h('div', { className: 'bff-row' }, h('strong', null, item.title), badge(t(kind[item.action][0]), kind[item.action][1]), item.current && item.action === 'update' ? badge(t('cardsPanel.current'), 'ok', icon('check')) : null),
          item.action === 'update' ? h('div', { className: 'bff-small bff-muted' }, `${t('cardsPanel.syncChanged')}: ${item.changed.map(label).join('、')}`) : null))),
      sync.items.some(item => item.current && item.action === 'update') ? h('p', { key: 'current', className: 'bff-muted' }, t('cardsPanel.syncCurrent')) : null,
      sync.blocked ? alert('danger', t(sync.blocked === 'full' ? 'cardsPanel.syncFull' : 'cardsPanel.syncDuplicate'), { key: 'blocked' }) : null,
      !sync.blocked && !writes.length ? h('p', { key: 'nothing', className: 'bff-muted' }, t('cardsPanel.syncNothing')) : null,
      h('p', { key: 'keep', className: 'bff-small bff-muted' }, t('cardsPanel.syncKeeps'))].filter(Boolean);
  }
  function cardSyncConfirmation() {
    const close = () => setCardSync(null), writes = cardSync.items.filter(item => item.action !== 'same');
    return dialog(t('cardsPanel.syncTitle'), cardSyncBody(cardSync), [
      button('cardsPanel.cancel', close, { className: 'bff-ghost', autoFocus: true, key: 'cancel' }),
      button('cardsPanel.syncConfirm', () => applyCardSync(cardSync), { icon: 'check', key: 'confirm', disabled: busy || Boolean(cardSync.blocked) || !writes.length })], close);
  }
  function cardConfirmation() {
    const target = cards?.cards.find(card => card.id === cardConfirm.id), close = () => setCardConfirm(null);
    if (!target || target.current) return null;
    const activate = cardConfirm.kind === 'activate';
    return dialog(t(activate ? 'cardsPanel.activateTitle' : 'cardsPanel.deleteTitle'), [h('p', { key: 'card' }, h('strong', null, target.title)), h('p', { key: 'warning', className: 'bff-muted' }, t(activate ? 'cardsPanel.activateWarning' : 'cardsPanel.deleteWarning'))], [
      button('cardsPanel.cancel', close, { className: 'bff-ghost', autoFocus: true, key: 'cancel' }),
      activate
        ? button('cardsPanel.activateConfirm', () => run(async () => {
          await request('/persona/cards/activate', { id: target.id, expectedRevision: data.persona.revision });
          await load(); await loadCards(); setNotice(t('cardsPanel.activated'));
        }), { icon: 'check', key: 'confirm' })
        : button('cardsPanel.deleteConfirm', () => run(async () => {
          const value = await request('/persona/cards/delete', { id: target.id });
          if (!validCards(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
          setCards(value); setCardConfirm(null);
          if (cardEdit === target.id) { setCardEdit(null); setCardMeta(null); setDraft(personaDraft(data.persona.value)); setPersonaPreview(null); }
          setNotice(t('cardsPanel.deleted'));
        }), { className: 'bff-danger', icon: 'trash', key: 'confirm' })], close);
  }
  function personaExamples() {
    const examples = draft.examples;
    const change = next => setDraft({ ...draft, examples: next });
    const move = (from, to) => { const next = [...examples]; next.splice(to, 0, next.splice(from, 1)[0]); change(next); };
    return h('fieldset', { className: 'bff-card' }, h('legend', { className: 'bff-sr-only' }, t('personaPanel.examples')),
      cardHead(h('h2', { 'aria-hidden': true }, t('personaPanel.examples'), ' ', badge(String(examples.length)))),
      examples.length ? null : h('div', { className: 'bff-empty' }, icon('channels'), h('p', null, t('personaPanel.noExamples'))),
      ...examples.map((entry, index) => h('div', { key: index, className: 'bff-example' },
        h('div', { className: 'bff-spread' }, h('span', { className: 'bff-small bff-subtle bff-mono' }, `#${index + 1}`),
          h('div', { className: 'bff-actions' },
            button('personaPanel.moveUp', () => move(index, index - 1), { disabled: busy || index === 0, className: 'bff-ghost bff-sm', icon: 'up' }),
            button('personaPanel.moveDown', () => move(index, index + 1), { disabled: busy || index === examples.length - 1, className: 'bff-ghost bff-sm', icon: 'down' }),
            button('personaPanel.removeExample', () => change(examples.filter((_, i) => i !== index)), { className: 'bff-danger-ghost bff-sm', icon: 'trash' }))),
        ...['user', 'assistant'].map(side => h('label', { key: side }, h('span', null, `${index + 1}. ${t(side === 'user' ? 'personaPanel.exampleUser' : 'personaPanel.exampleAssistant')}`),
          h('textarea', { name: `example-${index}-${side}`, value: entry[side], rows: 2, disabled: busy, onChange: event => change(examples.map((item, i) => i === index ? { ...item, [side]: event.target.value } : item)) }))))),
      h('div', { className: 'bff-actions' }, button('personaPanel.addExample', () => change([...examples, { user: '', assistant: '' }]), { className: 'bff-sm', icon: 'plus' })));
  }
  function personaPreviewCard() {
    const source = JSON.stringify(personaPatch(draft));
    const current = personaPreview?.source === source ? personaPreview : null;
    return h('section', { className: 'bff-card' }, cardHead(h('div', null, h('h2', null, t('personaPanel.previewTitle')), text('personaPanel.previewHint'))),
      h('div', { className: 'bff-actions' }, button('personaPanel.preview', () => run(async () => {
        const value = await request('/persona/preview', { patch: JSON.parse(source) });
        setPersonaPreview({ source, text: value.text, chars: value.chars, limit: value.limit });
      }), { className: 'bff-sm', icon: 'eye' })),
      current && h(React.Fragment, null,
        h('div', { className: 'bff-spread bff-small' }, h('span', { className: 'bff-muted' }, t('personaPanel.previewCount')), h('span', { className: 'bff-mono' }, `${current.chars} / ${current.limit}`)),
        h('div', { className: `bff-progress ${current.chars > current.limit ? 'over' : ''}`, 'aria-hidden': true }, h('i', { style: { width: `${Math.min(100, current.limit > 0 ? current.chars / current.limit * 100 : 100)}%` } })),
        current.chars > current.limit ? alert('danger', t('personaPanel.previewTruncated'), { role: 'alert' }) : h('p', { className: 'bff-row bff-muted' }, badge(t('personaPanel.previewFits'), 'ok', icon('check'))),
        h('textarea', { className: 'bff-preview', readOnly: true, value: current.text, rows: 16, 'aria-label': t('personaPanel.previewTitle') })));
  }
  function personaFiles() {
    function exportJSON() {
      const url = URL.createObjectURL(new Blob([personaExport(draft)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url; link.download = `persona-${(draft.name || 'persona').replace(/[^\p{L}\p{N}_-]+/gu, '_')}-${new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)}.json`;
      link.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
    }
    async function importJSON(event) {
      const file = event.target.files?.[0]; event.target.value = '';
      if (!file) return;
      setError(''); setNotice('');
      try {
        if (file.size > 98304) throw new Error('too large');
        setDraft(personaImport(await file.text(), data.persona.default)); setNotice(t('personaPanel.imported'));
      } catch { setError(t('personaPanel.invalidFile')); }
    }
    return h('section', { className: 'bff-card' }, text('personaPanel.importHint'),
      h('div', { className: 'bff-actions' },
        button('personaPanel.export', exportJSON, { className: 'bff-ghost bff-sm', icon: 'download' }),
        h('label', { className: 'bff-file-btn' }, icon('upload'), h('span', null, t('personaPanel.import')), h('input', { type: 'file', className: 'bff-sr-only', accept: 'application/json,.json', disabled: busy, onChange: event => { void importJSON(event); } })),
        data.persona.default && button('personaPanel.loadDefault', () => { setDraft(personaDraft(data.persona.default)); setNotice(t('personaPanel.defaultLoaded')); }, { className: 'bff-ghost bff-sm', icon: 'reset' })));
  }
  function qqSettings() {
    const gated = busy || !qq?.loggedIn || !qq?.paused || !data.world.paused;
    return h('section', { className: 'bff-card' }, cardHead(h('div', null, h('h2', null, t('qqTitle')), text('qqPrivateHint')),
      button('qqRefresh', () => run(async () => { await loadQQ(); await load(); }), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      !qq ? text('qqStatusPending') : h(React.Fragment, null,
        h('div', { role: 'status', className: 'bff-actions' }, badge(t(qq.loggedIn ? 'qqLoggedIn' : 'qqWaitingLogin'), qq.loggedIn ? 'ok' : 'warn', h('span', { className: 'bff-dot' })),
          badge(t(qq.connected ? 'qqConnected' : 'qqDisconnected'), qq.connected ? 'ok' : 'danger', h('span', { className: 'bff-dot' }))),
        h('div', { className: 'bff-stack-sm' }, text(qq.configured ? 'qqConfigured' : 'qqNotConfigured'), text(qq.callerConfigured ? 'qqCallerConfigured' : 'qqCallerMissing'), text(qq.paused ? 'qqPaused' : 'qqRunning')),
        !qq.loggedIn && alert('info', t('qqLoginHint')),
        (!data.world.paused || !qq.paused) && alert('warn', t('qqPauseRequired')),
        h('form', { onSubmit: event => { event.preventDefault(); if (!qq.loggedIn || !qq.paused || !data.world.paused) return; void run(async () => {
          await request('/qq', qqPayload(qqCallerInput.current?.value || ''));
          if (qqCallerInput.current) qqCallerInput.current.value = '';
          await loadQQ(); await load(); setNotice(t('saved'));
        }); } },
        h('label', null, h('span', null, t('qqCallerUID')), h('input', { ref: qqCallerInput, type: 'text', inputMode: 'numeric', pattern: '[0-9]+', required: true, disabled: gated, autoComplete: 'off', spellCheck: false })),
        text('qqCallerHint'), text('qqCallerPrivacy'),
        h('button', { type: 'submit', disabled: gated }, t('qqSave')))));
  }
  // Which screen driver is running, beside the one this release was made with (its image is released apart).
  function wechatDriver() {
    const { version, expected } = wechat.driver ?? {};
    if (!expected) return null;
    if (!version) return text('wechatOwner.driverUnknown');
    if (version === expected) return h('p', { className: 'bff-muted' }, t('wechatOwner.driverCurrent').replace('{version}', version));
    // 0.1.0 is the driver without thumbnails and quotes (capabilities/wechat/DRIVER-API.md, GET /health).
    return alert('warn', t('wechatOwner.driverOther').replace('{version}', version).replace('{expected}', expected) + (version === '0.1.0' ? t('wechatOwner.driverNoPictures') : ''));
  }
  // WeChat's one setting here: the owner's remark code (only while paused, as on QQ). Not shown where WeChat is not
  // prepared; its online state is on the channel's row above.
  function wechatSettings() {
    if (!wechat) return null;
    const gated = busy || !wechat.paused || !data.world.paused;
    return h('section', { className: 'bff-card' }, cardHead(h('div', null, h('h2', null, t('wechatOwner.title')), text('wechatOwner.hint')),
      button('wechatOwner.refresh', () => run(async () => { await loadWeChat(); await load(); }), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      h('div', { className: 'bff-stack-sm' }, text(wechat.configured ? 'wechatOwner.configured' : 'wechatOwner.notConfigured'), wechatDriver()),
      (!data.world.paused || !wechat.paused) && alert('warn', t('wechatOwner.pauseRequired')),
      h('form', { onSubmit: event => { event.preventDefault(); if (gated) return; void run(async () => {
        await request('/wechat', wechatPayload(wechatOwnerInput.current?.value || ''));
        if (wechatOwnerInput.current) wechatOwnerInput.current.value = '';
        await loadWeChat(); await load(); setNotice(t('saved'));
      }); } },
      h('label', null, h('span', null, t('wechatOwner.code')), h('input', { ref: wechatOwnerInput, type: 'text', pattern: '[Zz][0-9]{2}', maxLength: 3, required: true, disabled: gated, autoComplete: 'off', spellCheck: false })),
      text('wechatOwner.codeHint'),
      h('button', { type: 'submit', disabled: gated }, t('wechatOwner.save'))));
  }
  // Group chat on QQ (and WeChat: the groups its screen driver showed lately): every group her account is in, one row each, with a switch. Enabling asks first and says what
  // it means; there is no "leave the group" here, and a group that is not enabled is only a row: she is silent in it.
  function groupsCard() {
    const apply = value => { if (validGroups(value)) { setGroups(value); setGroupConfirm(null); setGroupNames(null); } };
    const act = (path, payload) => run(async () => { apply(await request(path, payload)); setNotice(t('saved')); });
    const tone = { enabled: 'ok', disabled: 'warn', none: '' }, names = groupNames ?? (groups ? groups.settings.callNames.join('，') : '');
    const asked = groups && groupConfirm ? groups.groups.find(row => row.groupId === groupConfirm) : null;
    // A row's channel: WeChat rows say so; every other row is QQ's (as the list always was).
    const channelOf = row => row.capabilityId === 'wechat' ? 'wechat' : 'qq';
    return h('section', { className: 'bff-card' }, cardHead(h('div', null, h('h2', null, t('groups.title')), text('groups.hint')),
      button('refresh', () => run(() => loadGroups()), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      !groups ? text('groups.unavailable') : h(React.Fragment, null,
        !groups.available && alert('warn', t('groups.bridgeDown')),
        groups.groups.length ? h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['groups.group', 'groups.size', 'groups.state', 'groups.recorded', 'groups.action'].map(key => h('th', { key, scope: 'col' }, t(key))))),
          h('tbody', null, ...groups.groups.map(row => h('tr', { key: row.groupId },
            h('td', null, ...(row.capabilityId === 'wechat' ? [`${t('groups.wechat')} · `] : []), row.name || t(row.present ? 'groups.unnamed' : 'groups.left'), ' ', h('code', { className: 'bff-subtle' }, row.groupId)),
            h('td', { className: 'bff-mono' }, row.memberCount === null ? '—' : String(row.memberCount)),
            h('td', null, badge(t(`groups.states.${row.state}`), tone[row.state], h('span', { className: 'bff-dot' }))),
            h('td', { className: 'bff-small bff-muted' }, row.state === 'none' ? '—' : `${t('groups.members')} ${row.members} · ${t('groups.digests')} ${row.digests} · ${t('groups.lastReply')} ${row.lastReplyAt ? time(row.lastReplyAt) : '—'}`),
            h('td', null, row.state === 'enabled' ? button('groups.disable', () => act('/groups/disable', { capabilityId: channelOf(row), groupId: row.groupId }), { className: 'bff-ghost bff-sm' })
              : row.present && (channelOf(row) === 'wechat' ? groups.wechatAvailable === true : groups.available) ? button('groups.enable', () => setGroupConfirm(row.groupId), { className: 'bff-ghost bff-sm' }) : null)))))) : text('groups.none'),
        asked && h('div', { className: 'bff-alert warn', role: 'alertdialog', 'aria-label': t('groups.confirmTitle') }, icon('alert'), h('div', { className: 'bff-stack-sm' },
          h('p', null, h('strong', null, `${t('groups.confirmTitle')}${asked.name ? `：${asked.name}` : ''}`)),
          h('ul', null, ...['groups.confirm1', 'groups.confirm2', 'groups.confirm3', ...(channelOf(asked) === 'wechat' ? ['groups.wechatConfirm1', 'groups.wechatConfirm2'] : [])].map(key => h('li', { key }, t(key)))),
          h('p', { className: 'bff-small bff-muted' }, t('groups.confirmNote')),
          h('div', { className: 'bff-actions' }, button('groups.confirmEnable', () => act('/groups/enable', { capabilityId: channelOf(asked), groupId: asked.groupId })), button('groups.cancel', () => setGroupConfirm(null), { className: 'bff-ghost' })))),
        h('form', { onSubmit: event => { event.preventDefault(); void run(async () => { apply(await request('/groups/settings', callNamesPayload(names))); setNotice(t('saved')); }); } },
          h('label', null, h('span', null, t('groups.callNames')), h('input', { type: 'text', value: names, disabled: busy, autoComplete: 'off', spellCheck: false, onChange: event => setGroupNames(event.target.value) })),
          text('groups.callNamesHint'),
          h('button', { type: 'submit', disabled: busy || groupNames === null }, t('groups.saveNames')))));
  }
  // Her sticker library (design §1.1), on the channels page because stickers are QQ's own: the pictures collected
  // from others that wait for the owner's word, the library itself (rename, retag, off and on), and an upload form.
  // Who sent a picture never reaches this page: the list carries a number per picture.
  function stickersCard() {
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const act = (path, payload, notice) => run(async () => { await request(path, payload); await loadStickers(); if (notice) setNotice(t(notice)); });
    const picture = item => stickerImages[item.hash] ? h('img', { className: 'bff-sticker', src: stickerImages[item.hash], alt: item.name, loading: 'lazy' }) : h('span', { className: 'bff-sticker', 'aria-hidden': true });
    const what = item => item.description ? `${item.description}${item.machine === false ? '' : `（${t('stickers.machine')}）`}` : t('stickers.undescribed');
    const waiting = stickers ? stickers.stickers.filter(item => item.level === 'pending') : [], library = stickers ? stickers.stickers.filter(item => item.level !== 'pending') : [];
    const tone = level => level === 'owner' ? 'primary' : 'ok';
    const upload = describe => run(async () => {
      const imageBase64 = await readStickerFile(stickerFileInput.current?.files?.[0]);
      if (describe) {
        const value = await request('/stickers/describe', { imageBase64 });
        if (value?.recognized !== true) { setNotice(t(value?.reason === 'spend' ? 'stickers.describeSpend' : 'stickers.describeBudget')); return; }
        setStickerNew({ name: stickerNew.name || String(value.name ?? ''), tags: stickerNew.tags || (Array.isArray(value.tags) ? value.tags.join('、') : ''), description: String(value.description ?? '') });
        return;
      }
      const value = await request('/stickers/upload', { imageBase64, ...stickerWords(stickerNew.name, stickerNew.tags) });
      if (stickerFileInput.current) stickerFileInput.current.value = '';
      setStickerNew(STICKER_NEW); await loadStickers(); setNotice(t(value?.already ? 'stickers.uploadedAlready' : 'stickers.uploaded'));
    });
    return h('section', { className: 'bff-card' },
      cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('sparkles')), h('h2', null, t('stickers.title'))),
        button('refresh', () => run(() => loadStickers()), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('stickers.hint'),
      !stickers ? text('stickers.unavailable') : h(React.Fragment, null,
        h('p', { className: 'bff-small bff-muted' }, `${t('stickers.count.library')} ${library.length} · ${t('stickers.count.pending')} ${waiting.length} · ${t('stickers.count.rejected')} ${stickers.rejected}`
          // Waiting ones nobody sent again for 30 days expire; the waiting list's safety value made room (shown once reached).
          + (Number.isFinite(stickers.expired) ? ` · ${t('stickers.count.expired')} ${stickers.expired}` : '')
          + (Number.isFinite(stickers.evicted?.count) && stickers.evicted.count > 0 ? ` · ${t('stickers.count.evicted')} ${stickers.evicted.count}${Number.isFinite(stickers.evicted.lastAt) ? `（${time(stickers.evicted.lastAt)}）` : ''}` : '')),
        h('h3', null, t('stickers.pendingTitle')),
        h('p', { className: 'bff-small bff-muted' }, t('stickers.pendingHint')),
        !waiting.length ? text('stickers.pendingEmpty') : h('div', null, ...waiting.slice(0, STICKER_PAGE).map(item => h('div', { className: 'bff-list-row', key: item.hash },
          picture(item),
          h('div', { className: 'bff-grow' }, h('p', null, what(item)), h('p', { className: 'bff-small bff-muted' }, `${t('stickers.senders')}: ${item.senders} · ${t('stickers.name')}: ${item.name}`)),
          h('div', { className: 'bff-actions' }, button('stickers.approve', () => act('/stickers/approve', { hash: item.hash }, 'stickers.approved'), { className: 'bff-primary bff-sm' }),
            button('stickers.reject', () => act('/stickers/reject', { hash: item.hash }, 'stickers.rejected'), { className: 'bff-ghost bff-sm' }))))),
        waiting.length > STICKER_PAGE ? h('p', { className: 'bff-small bff-muted' }, `${t('stickers.pendingMore')} ${waiting.length - STICKER_PAGE}`) : null,
        h('form', { className: 'bff-stack-sm', onSubmit: event => { event.preventDefault(); void run(async () => {
          const count = Number(stickerThreshold);
          if (!Number.isInteger(count) || count < 2 || count > 20) throw Object.assign(new Error('invalid_sticker'), { code: 'invalid_sticker' });
          await request('/stickers/settings', { publicThreshold: count }); setStickerThreshold(''); await loadStickers(); setNotice(t('saved'));
        }); } },
          h('label', null, h('span', null, `${t('stickers.threshold')}（${t('stickers.thresholdNow')} ${stickers.publicThreshold}）`), h('input', { type: 'number', min: 2, max: 20, step: 1, value: stickerThreshold, placeholder: String(stickers.publicThreshold), disabled: busy, onChange: event => setStickerThreshold(event.target.value) })),
          h('div', { className: 'bff-actions' }, h('button', { type: 'submit', className: 'bff-sm', disabled: busy || stickerThreshold === '' }, t('stickers.thresholdSave')))),
        h('h3', null, t('stickers.libraryTitle')),
        !library.length ? text('stickers.libraryEmpty') : h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['picture', 'name', 'level', 'senders', 'uses', 'action'].map(key => h('th', { key, scope: 'col' }, t(`stickers.columns.${key}`))))),
          h('tbody', null, ...library.slice(0, stickerShown).map(item => {
            const editing = stickerEdit?.hash === item.hash;
            return h('tr', { key: item.hash },
              h('td', null, picture(item)),
              h('td', null, editing ? h('div', { className: 'bff-stack-sm' },
                h('label', null, h('span', null, t('stickers.name')), h('input', { type: 'text', maxLength: 12, value: stickerEdit.name, disabled: busy, onChange: event => setStickerEdit({ ...stickerEdit, name: event.target.value }) })),
                h('label', null, h('span', null, t('stickers.tags')), h('input', { type: 'text', value: stickerEdit.tags, disabled: busy, onChange: event => setStickerEdit({ ...stickerEdit, tags: event.target.value }) })))
                : h(React.Fragment, null, h('p', null, item.name), h('p', { className: 'bff-small bff-muted' }, item.tags.join('、') || '—'), h('p', { className: 'bff-small bff-muted' }, what(item)))),
              h('td', null, badge(named(`stickers.level.${item.level}`, item.level), tone(item.level)), item.status === 'disabled' ? badge(t('stickers.disabled'), 'warn') : null),
              h('td', null, String(item.senders)),
              h('td', null, String(item.uses)),
              h('td', null, h('div', { className: 'bff-actions' }, ...(editing ? [
                button('stickers.save', () => run(async () => { await request('/stickers/update', { hash: item.hash, ...stickerWords(stickerEdit.name, stickerEdit.tags) }); await loadStickers(); setNotice(t('saved')); }), { className: 'bff-primary bff-sm' }),
                button('stickers.cancel', () => setStickerEdit(null), { className: 'bff-ghost bff-sm' }),
              ] : [
                button('stickers.edit', () => setStickerEdit({ hash: item.hash, name: item.name, tags: item.tags.join('、') }), { className: 'bff-ghost bff-sm' }),
                button(item.status === 'disabled' ? 'stickers.enable' : 'stickers.disable', () => act('/stickers/update', { hash: item.hash, status: item.status === 'disabled' ? 'active' : 'disabled' }), { className: 'bff-ghost bff-sm' }),
                item.level === 'public' ? button('stickers.reject', () => act('/stickers/reject', { hash: item.hash }, 'stickers.rejected'), { className: 'bff-ghost bff-sm' }) : null,
              ]))));
          })))),
        library.length > stickerShown ? h('div', { className: 'bff-actions' }, button('stickers.more', () => { const shown = stickerShown + STICKER_PAGE; setStickerShown(shown); void loadStickerImages(stickers, token, shown); }, { className: 'bff-ghost bff-sm' })) : null,
        h('h3', null, t('stickers.uploadTitle')),
        h('p', { className: 'bff-small bff-muted' }, t('stickers.uploadHint')),
        h('form', { className: 'bff-stack-sm', onSubmit: event => { event.preventDefault(); void upload(false); } },
          h('label', null, h('span', null, t('stickers.file')), h('input', { ref: stickerFileInput, type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', required: true, disabled: busy })),
          h('label', null, h('span', null, t('stickers.name')), h('input', { type: 'text', maxLength: 12, value: stickerNew.name, disabled: busy, onChange: event => setStickerNew({ ...stickerNew, name: event.target.value }) })),
          h('label', null, h('span', null, t('stickers.tags')), h('input', { type: 'text', value: stickerNew.tags, placeholder: t('stickers.tagsHint'), disabled: busy, onChange: event => setStickerNew({ ...stickerNew, tags: event.target.value }) })),
          stickerNew.description ? h('p', { className: 'bff-small bff-muted' }, `${stickerNew.description}（${t('stickers.machine')}）`) : null,
          h('div', { className: 'bff-actions' }, button('stickers.describe', () => upload(true), { className: 'bff-ghost bff-sm', icon: 'sparkles' }),
            h('button', { type: 'submit', className: 'bff-primary bff-sm', disabled: busy }, t('stickers.upload'))))));
  }
  // "Try it on me": one run she starts herself, in the owner's own QQ conversation only, and how the newest ones ended.
  // The request carries nothing: who it goes to is decided by Authority, never by this page.
  function initiationCard() {
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const tone = result => result === 'sent' ? 'ok' : ['unknown', 'failed', 'partial'].includes(result) ? 'danger' : ['dropped', 'deferred', 'declined'].includes(result) ? 'warn' : 'primary';
    return h('section', { className: 'bff-card' },
      cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('sparkles')), h('h2', null, t('initiative.title'))),
        button('refresh', () => run(() => loadInitiations()), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('initiative.hint'),
      h('div', { className: 'bff-actions' }, button('initiative.poke', () => run(async () => {
        const value = await request('/initiative/poke', {});
        await loadInitiations();
        setNotice(t(value?.already ? 'initiative.already' : value?.status === 'closed' ? 'initiative.refused' : 'initiative.queued'));
      }), { className: 'bff-primary', icon: 'sparkles' })),
      !initiations ? text('initiative.unavailable') : !initiations.items.length ? text('initiative.empty') : h('div', { className: 'bff-table' }, h('table', null,
        h('thead', null, h('tr', null, ...['time', 'result', 'reason'].map(key => h('th', { key, scope: 'col' }, t(`initiative.columns.${key}`))))),
        h('tbody', null, ...initiations.items.filter(item => item.kind !== 'completion').slice(0, 10).map(item => {
          const { result, reason } = initiationResult(item);
          return h('tr', { key: item.id }, h('td', { style: { whiteSpace: 'nowrap' } }, time(item.createdAt)),
            h('td', null, badge(named(`initiative.result.${result}`, result), tone(result))),
            h('td', null, reason ? named(`initiative.reason.${reason}`, reason) : named(`initiative.note.${result}`, '—')));
        })))));
  }
  // Her window of the day as typed (two HH:MM, the earlier first, e.g. 09:00-23:00), checked before anything is sent.
  const wakeWindow = typed => {
    const wanted = typed.replace(/：/g, ':').split(/\s*(?:-|–|—|~|～|到|至|\s)\s*/).filter(Boolean);
    if (wanted.length !== 2 || wanted.some(value => !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) || wanted[0] >= wanted[1]) throw Object.assign(new Error('invalid_wake'), { code: 'invalid_wake' });
    return { from: wanted[0], to: wanted[1] };
  };
  // Her night as typed (bed time first, then the time she wakes, e.g. 01:00-07:00 or 23:30-07:30; Authority checks
  // that they are 2 to 12 hours apart).
  const sleepWindow = typed => {
    const wanted = typed.replace(/：/g, ':').split(/\s*(?:-|–|—|~|～|到|至|\s)\s*/).filter(Boolean);
    if (wanted.length !== 2 || wanted.some(value => !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) || wanted[0] === wanted[1]) throw Object.assign(new Error('invalid_wake'), { code: 'invalid_wake' });
    return { sleepAt: wanted[0], wakeAt: wanted[1] };
  };
  // Her initiative (design §3.0), the page of that name, from GET /initiative: waking (the switch, how many times a
  // day and the window they are drawn in, "wake now"), the wake log (when and why she woke, how many cards she was given, what she did, whom she named, what
  // the checks said and whether anything went out), and reaching out (the switch, the fuses, each person's switch).
  // People appear as opaque labels. Her moods and notes are on the memory page (essays).
  function wakeCards() {
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const head = (title, name) => cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon(name)), h('h2', null, t(title))),
      button('refresh', () => run(() => loadWake()), { className: 'bff-ghost bff-sm', icon: 'refresh' }));
    if (!wake) return [h('section', { className: 'bff-card', key: 'wake' }, head('wake.title', 'clock'), text('wake.hint'), text('wake.unavailable'))];
    const { enabled, count, from, to, maxCount = 12 } = wake.wake, reach = wake.reach;
    // Her night (an Authority before it sends none): its two centres, tonight's times, whether she is asleep.
    const sleep = wake.sleep && typeof wake.sleep === 'object' ? wake.sleep : null, night = sleep?.night ?? null;
    const save = payload => run(async () => { await request('/initiative/settings', payload); await loadWake(); setNotice(t('saved')); });
    const tail = outcome => outcome.replace(/^[a-z]+:/, '');
    const ended = outcome => named(`wake.outcome.${outcome.replace(/:.*$/, '')}`, outcome) + (outcome.includes(':') ? `（${named(`wake.skip.${tail(outcome)}`, tail(outcome))}）` : '');
    const did = entry => entry.outcome !== 'done' ? ended(entry.outcome)
      : entry.did?.rested ? t('wake.did.rested') : ['mood', 'note'].filter(key => entry.did?.[key]).map(key => `${t(`wake.did.${key}`)}${entry.did[key] === 'accepted' ? '' : `（${t('wake.did.refused')}）`}`).concat(Number.isInteger(entry.did?.reach) ? [`${t('wake.did.reach')} ${entry.did.reach}`] : [])
        // What she did on her own (counts): searches, reads, and how many were not allowed.
        .concat(['search', 'read', 'videos', 'watch', 'make', 'activityRefused', 'wrote'].filter(key => Number.isInteger(entry.did?.[key])).map(key => `${t(`wake.did.${key}`)} ${entry.did[key]}`))
        // She asked for her work time (accepted, or why not).
        .concat(typeof entry.did?.work === 'string' ? [`${t('wake.did.work')}${entry.did.work === 'accepted' ? '' : `（${named(`wake.workRefused.${tail(entry.did.work)}`, tail(entry.did.work))}）`}`] : []).join('、') || '—';
    // (In her own time there are no cards to count.)
    const input = entry => !entry.ownTime && Number.isInteger(entry.counts?.cards) ? `${entry.counts.cards}${Object.keys(entry.counts.excluded ?? {}).length ? `（${t('wake.leftOut')} ${Object.entries(entry.counts.excluded).map(([reason, count]) => `${named(`wake.excluded.${reason}`, reason)} ×${count}`).join('、')}）` : ''}` : '—';
    // One person she named: the label, what the checks said (and why not), her reason as it was kept, what became of the request.
    const reached = (item, index) => {
      const why = String(item.check ?? '').replace(/^rejected:/, '');
      return h('p', { key: index, className: 'bff-small' }, h('span', { className: 'bff-mono' }, item.person ?? '?'), item.owner ? ` ${t('wake.owner')}` : '', '：',
        item.check === 'accepted' ? `${t('wake.check.accepted')} → ${item.outcome ? (item.outcome === 'sent' || item.outcome === 'partial' || item.outcome === 'declined' ? t(`wake.sent.${item.outcome}`) : `${t('wake.sent.none')}（${ended(item.outcome)}）`) : t('wake.sent.waiting')}`
          : `${t('wake.check.rejected')}（${named(`wake.rejected.${why}`, why)}）`,
        item.reason ? ` · ${t('wake.reasonGiven')}“${item.reason}”` : '');
    };
    const day = at => Number.isFinite(at) ? time(at) : '—';
    // Each person's inbox (an Authority before it sends none): what waits to be said to whom, and the rule it waits on.
    const inbox = Array.isArray(wake.inbox) ? wake.inbox : null;
    // Timed tasks (an Authority before them sends none: no card): each person's and hers; times and states, no text.
    const timed = wake.timed && Array.isArray(wake.timed.people) && Array.isArray(wake.timed.self) ? wake.timed : null;
    const timedRow = (who, item, kind, entityId) => h('tr', { key: `${kind}:${item.id}` },
      h('td', { className: 'bff-mono' }, who), h('td', { style: { whiteSpace: 'nowrap' } }, String(item.at ?? '—')),
      h('td', null, named(`wake.timed.repeat.${item.repeat}`, item.repeat), item.night ? ` · ${named(`wake.timed.night.${item.night}`, item.night)}` : '', item.quiet ? ` · ${t('wake.timed.quiet')}` : ''),
      h('td', { style: { whiteSpace: 'nowrap' } }, day(item.nextAt)), h('td', null, named(`wake.timed.state.${item.state}`, item.state),
        // One to be done rather than said: when that person last heard of it.
        item.quiet ? h('p', { className: 'bff-small bff-muted' }, Number.isFinite(item.toldAt) ? `${t('wake.timed.told')} ${day(item.toldAt)}` : t('wake.timed.untold')) : null),
      h('td', null, button('wake.timed.delete', () => setTimedConfirm({ kind, id: item.id, ...(entityId ? { entityId } : {}) }), { className: 'bff-danger-ghost bff-sm', icon: 'trash', disabled: busy })));
    // The fuses in force (an older Authority does not list them: no line rather than made-up numbers).
    const fuses = FUSES.filter(name => Number.isInteger(reach.fuses?.[name]));
    return [
      h('section', { className: 'bff-card', key: 'wake' }, head('wake.title', 'clock'),
        statusLine(`${t('wake.switch')}：${t(enabled ? 'wake.on' : 'wake.off')}`, enabled ? 'primary' : 'ok'),
        text('wake.hint'),
        h('p', { className: 'bff-small bff-muted' }, `${t('wake.today')} ${wake.wokeToday ?? 0} · ${t('wake.next')} ${enabled && Number.isFinite(wake.nextAt) ? time(wake.nextAt) : '—'} · ${t('wake.count')} ${count} · ${t('wake.window')} ${from}–${to}`),
        sleep ? h('p', { className: 'bff-small' }, `${t('wake.sleep.centres')} ${sleep.sleepAt}–${sleep.wakeAt} · ${t('wake.sleep.tonight')} ${night ? `${time(night.sleepAt)}–${time(night.wakeAt)}` : '—'} · ${sleep.asleep ? `${t('wake.sleep.asleep')}（${t('wake.sleep.since')} ${time(night?.fellAt)}）` : t('wake.sleep.awake') + (night?.postponed && !night.endedAt ? t('wake.sleep.postponed') : '')}`) : null,
        h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', checked: enabled, disabled: busy, onChange: event => { const next = event.target.checked; void save({ wake: { enabled: next } }); } }), h('span', null, t('wake.switch'))),
        h('form', { className: 'bff-stack-sm', onSubmit: event => { event.preventDefault(); void run(async () => {
          const counted = wakeCountDraft === '' ? {} : { count: Number(wakeCountDraft) };
          if (counted.count !== undefined && !(Number.isInteger(counted.count) && counted.count >= 1 && counted.count <= maxCount)) throw Object.assign(new Error('invalid_param'), { code: 'invalid_param' });
          await request('/initiative/settings', { wake: { ...counted, ...(wakeDraft === '' ? {} : wakeWindow(wakeDraft)) } }); setWakeDraft(''); setWakeCountDraft(''); await loadWake(); setNotice(t('saved'));
        }); } },
          h('label', null, h('span', null, t('wake.countLabel')), h('input', { type: 'number', min: 1, max: maxCount, step: 1, value: wakeCountDraft, placeholder: String(count), disabled: busy, onChange: event => setWakeCountDraft(event.target.value) })),
          h('label', null, h('span', null, t('wake.windowLabel')), h('input', { type: 'text', value: wakeDraft, placeholder: `${from}-${to}`, disabled: busy, onChange: event => setWakeDraft(event.target.value) })),
          h('div', { className: 'bff-actions' }, h('button', { type: 'submit', className: 'bff-sm', disabled: busy || (wakeDraft === '' && wakeCountDraft === '') }, t('wake.timesSave')),
            button('wake.now', () => run(async () => {
              const value = await request('/initiative/wake', {});
              await loadWake();
              setNotice(value?.blocked ? `${t('wake.blocked')}${named(`wake.skip.${value.blocked}`, value.blocked)}` : t('wake.asked'));
            }), { className: 'bff-primary bff-sm', icon: 'sparkles' }),
            // Ends tonight's night only; nothing else changes.
            sleep ? button('wake.sleep.wakeHer', () => run(async () => {
              const value = await request('/initiative/sleep/wake', {});
              await loadWake();
              setNotice(t(value?.ended ? 'wake.sleep.woken' : 'wake.sleep.notAsleep'));
            }), { className: 'bff-sm', icon: 'sparkles' }) : null))),
      h('section', { className: 'bff-card', key: 'log' }, head('wake.log', 'note'),
        !wake.log.length ? text('wake.noLog') : h('div', { className: 'bff-table bff-scroll' }, h('table', null,
          h('thead', null, h('tr', null, ...['time', 'reason', 'cards', 'did', 'reach'].map(key => h('th', { key, scope: 'col' }, t(`wake.columns.${key}`))))),
          h('tbody', null, ...wake.log.slice(0, 40).map(entry => entry.type === 'skip'
            ? h('tr', { key: 'skip:' + entry.day }, h('td', { style: { whiteSpace: 'nowrap' } }, entry.day), h('td', { colSpan: 4 }, `${t('wake.skipped')}: ${Object.entries(entry.counts ?? {}).map(([reason, count]) => `${named(`wake.skip.${reason}`, reason)} ×${count}`).join('、')}`))
            // One night of hers: when she fell asleep and woke (or that she did not sleep), how, and how many private
            // conversations somebody wrote in meanwhile.
            : entry.type === 'sleep' ? h('tr', { key: entry.id }, h('td', { style: { whiteSpace: 'nowrap' } }, time(entry.fellAt ?? entry.sleepAt)), h('td', { colSpan: 4 },
              `${t('wake.sleep.logged')}：${Number.isFinite(entry.fellAt) ? `${time(entry.fellAt)} → ${time(entry.endedAt)}` : t('wake.sleep.noSleep')}（${named(`wake.sleep.ended.${entry.ended}`, entry.ended)}）${entry.postponed ? t('wake.sleep.postponed') : ''} · ${t('wake.sleep.streams')} ${entry.streams ?? 0}`))
            : h('tr', { key: entry.id }, h('td', { style: { whiteSpace: 'nowrap' } }, time(entry.at)), h('td', null, named(`wake.reason.${entry.reason}`, entry.reason), entry.ownTime ? ` · ${t('wake.ownTime')}` : ''), h('td', null, input(entry)), h('td', null, did(entry)),
                // (An entry of the release before this one has no `reach`: it only worked a pick through and sent nothing.)
                // (Her work time names nobody: there is no card in it.)
                h('td', null, entry.type === 'work' ? '—' : !Array.isArray(entry.reach) ? t('wake.older') : !entry.reach.length ? t('wake.nobody') : entry.reach.map(reached)))))))),
      h('section', { className: 'bff-card', key: 'inbox' }, head('wake.inbox.title', 'note'),
        text('wake.inbox.hint'),
        !inbox ? text('wake.unavailable') : !inbox.length ? text('wake.inbox.empty') : h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['person', 'kind', 'status', 'rule', 'since'].map(key => h('th', { key, scope: 'col' }, t(`wake.inbox.columns.${key}`))))),
          h('tbody', null, ...inbox.flatMap(entry => entry.items.map(item => h('tr', { key: item.id },
            h('td', { className: 'bff-mono' }, entry.person, entry.owner ? ` ${t('wake.owner')}` : ''),
            h('td', null, named(`wake.inbox.kind.${item.kind === 'notice' ? 'notice' : item.source}`, item.kind), item.mergedInto ? ` ${t('wake.inbox.merged')}` : ''),
            h('td', null, named(`wake.inbox.status.${item.status}`, item.status)),
            h('td', null, named(`wake.inbox.rule.${item.rule}`, item.rule)),
            h('td', { style: { whiteSpace: 'nowrap' } }, day(item.createdAt))))))))),
      timed ? h('section', { className: 'bff-card', key: 'timed' }, head('wake.timed.title', 'clock'),
        text('wake.timed.hint'),
        !timed.people.length && !timed.self.length ? text('wake.timed.empty') : h('div', { className: 'bff-table bff-scroll' }, h('table', null,
          h('thead', null, h('tr', null, ...['person', 'at', 'repeat', 'next', 'state', 'action'].map(key => h('th', { key, scope: 'col' }, t(`wake.timed.columns.${key}`))))),
          h('tbody', null,
            ...timed.people.flatMap(entry => entry.items.map(item => timedRow(`${entry.person}${entry.owner ? ` ${t('wake.owner')}` : ''}`, item, 'intent', item.entityId))),
            ...timed.self.map(item => timedRow(t('wake.timed.self'), item, 'self')))))) : null,
      timedConfirm ? h(React.Fragment, { key: 'timedConfirm' }, dialog(t('wake.timed.deleteTitle'), [h('p', { key: 'warning', className: 'bff-muted' }, t(timedConfirm.kind === 'self' ? 'wake.timed.deleteSelfWarning' : 'wake.timed.deleteWarning'))], [
        button('cardsPanel.cancel', () => setTimedConfirm(null), { className: 'bff-ghost', autoFocus: true, key: 'cancel' }),
        button('wake.timed.deleteConfirm', () => run(async () => {
          if (timedConfirm.kind === 'self') await request('/initiative/timer/delete', { id: timedConfirm.id });
          else await request('/memory/intent/delete', { entityId: timedConfirm.entityId, id: timedConfirm.id });
          setTimedConfirm(null); await loadWake(); setNotice(t('saved'));
        }), { className: 'bff-danger', icon: 'trash', key: 'confirm' })], () => setTimedConfirm(null))) : null,
      // Her workspace (an Authority before it sends no `workspace` key: no card): what the executor last reported, sizes,
      // names and times only; no file's text is ever here. Read-only.
      // Clearing it (POST /workspace/clear) is asked for here and done by the executor at her next wake-up or work time;
      // the button is off while no workspace has been reported (Authority refuses then).
      'workspace' in wake ? h('section', { className: 'bff-card', key: 'workspace' }, head('wake.workspace.title', 'note'),
        text('wake.workspace.hint'),
        wake.workPending ? statusLine(t('wake.workspace.pending'), 'primary') : null,
        wake.workspaceClear ? statusLine(t('wake.workspace.clearAsked'), 'primary') : null,
        wake.workspaceClear?.failed ? statusLine(`${t('wake.workspace.clearFailed')}${wake.workspaceClear.failed.code}`, 'danger') : null,
        wake.workspaceCleared && !wake.workspaceClear ? h('p', { className: 'bff-small bff-muted' }, t('wake.workspace.cleared').replace('{files}', String(wake.workspaceCleared.files)).replace('{dirs}', String(wake.workspaceCleared.dirs)).replace('{at}', time(wake.workspaceCleared.at))) : null,
        !wake.workspace ? text('wake.workspace.none') : h(React.Fragment, null,
          h('p', { className: 'bff-small bff-muted' }, `${t('wake.workspace.used')} ${bytes(wake.workspace.bytes)} / ${bytes(wake.workspace.maxBytes)} · ${t('wake.workspace.files')} ${wake.workspace.files} · ${t('wake.workspace.at')} ${time(wake.workspace.at)}`),
          !wake.workspace.list.length ? text('wake.workspace.empty') : h('div', { className: 'bff-table bff-scroll' }, h('table', null,
            h('thead', null, h('tr', null, ...['path', 'bytes', 'at'].map(key => h('th', { key, scope: 'col' }, t(`wake.workspace.columns.${key}`))))),
            h('tbody', null, ...wake.workspace.list.map(file => h('tr', { key: file.path },
              h('td', { className: 'bff-mono' }, file.path, file.outside ? h(React.Fragment, null, ' ', badge(t('wake.workspace.outside'), 'warn')) : null),
              h('td', null, bytes(file.bytes)), h('td', { style: { whiteSpace: 'nowrap' } }, time(file.at)))))))),
        'workspaceClear' in wake ? h('div', { className: 'bff-actions' }, button('wake.workspace.clear', () => setWorkspaceConfirm(true), { className: 'bff-danger bff-sm', icon: 'trash', disabled: busy || !wake.workspace || !!wake.workspaceClear })) : null) : null,
      workspaceConfirm ? h(React.Fragment, { key: 'workspaceConfirm' }, dialog(t('wake.workspace.clearConfirm'), [h('p', { key: 'warning', className: 'bff-muted' }, t('wake.workspace.clearWarning'))], [
        button('cardsPanel.cancel', () => setWorkspaceConfirm(false), { className: 'bff-ghost', autoFocus: true, key: 'cancel' }),
        button('wake.workspace.clearConfirmButton', () => run(async () => {
          await request('/workspace/clear', {});
          setWorkspaceConfirm(false); await loadWake(); setNotice(t('wake.workspace.clearAsked'));
        }), { className: 'bff-danger', icon: 'trash', key: 'confirm' })], () => setWorkspaceConfirm(false))) : null,
      h('section', { className: 'bff-card', key: 'reach' }, head('wake.reachTitle', 'people'),
        statusLine(`${t('wake.reachSwitch')}：${t(reach.enabled ? 'wake.on' : 'wake.off')}`, reach.enabled ? 'primary' : 'ok'),
        wake.fuse ? statusLine(`${t('wake.fuse')}${named(`wake.skip.fuse:${wake.fuse.name}`, wake.fuse.name)}`, 'danger') : null,
        text('wake.reachHint'),
        h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', checked: reach.enabled, disabled: busy, onChange: event => { const next = event.target.checked; void save({ reach: { enabled: next } }); } }), h('span', null, t('wake.reachSwitch'))),
        fuses.length ? h(React.Fragment, null, h('h3', null, t('wake.fuses')),
          h('dl', { className: 'bff-kv' }, ...fuses.map(name => h('div', { key: name }, h('dt', null, t(`params.fuse_${name}.label`)), h('dd', { className: 'bff-mono' }, String(reach.fuses[name])))))) : null,
        h('h3', null, t('wake.people')),
        text('wake.peopleHint'),
        !reach.people.length ? text('wake.noPeople') : h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['person', 'allowed', 'lastAt', 'reachedAt', 'unanswered', 'reached7', 'openIntents'].map(key => h('th', { key, scope: 'col' }, t(`wake.person.${key}`))))),
          h('tbody', null, ...reach.people.map(item => h('tr', { key: item.person },
            h('td', { className: 'bff-mono' }, item.person, item.owner ? ` ${t('wake.owner')}` : ''),
            h('td', null, h('input', { type: 'checkbox', 'aria-label': `${t('wake.person.allowed')} ${item.person}`, checked: item.enabled, disabled: busy, onChange: event => { const next = event.target.checked; void save({ reach: { people: { [item.person]: next } } }); } })),
            h('td', null, day(item.lastAt)), h('td', null, day(item.reachedAt)), h('td', null, String(item.unanswered ?? 0)), h('td', null, String(item.reached7 ?? 0)), h('td', null, String(item.openIntents ?? 0)))))))),
    ];
  }
  // What she keeps for herself, read on request (the memory page): an Authority without the route answers 404 and
  // the read fails like any other.
  async function loadSelf() {
    const value = await request('/self/reflection');
    if (!validReflection(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    setSelfView(value); setOlderActivities(null);
  }
  // The next older page of what she read on her own, after the oldest shown.
  async function loadOlderActivities() {
    const shown = [...(selfView?.activities ?? []), ...(olderActivities?.items ?? [])], value = await request('/self/reflection', undefined, token, { before: shown.at(-1).at });
    if (!validReflection(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    const known = new Set(shown.map(row => row.id));
    setOlderActivities({ items: [...(olderActivities?.items ?? []), ...(value.activities ?? []).filter(row => !known.has(row.id))], more: value.activitiesMore === true });
  }
  // The next older page of her moods and notes. The two lists are paged by one time: the later of the two lists'
  // oldest shown (of those that go on), so neither skips an entry; what is already shown is left out.
  async function loadOlderEssays() {
    const more = olderEssays?.more ?? wake?.more ?? {}, moods = [...(wake?.moods ?? []), ...(olderEssays?.moods ?? [])], notes = [...(wake?.notes ?? []), ...(olderEssays?.notes ?? [])];
    const before = Math.max(...[more.moods ? moods.at(-1)?.at : null, more.notes ? notes.at(-1)?.at : null].filter(Number.isFinite));
    const value = await request('/initiative', undefined, token, { before });
    if (!validWake(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    const fresh = (list, page) => { const known = new Set(list.map(entry => entry.id)); return page.filter(entry => !known.has(entry.id)); };
    setOlderEssays({ moods: [...(olderEssays?.moods ?? []), ...fresh(moods, value.moods)], notes: [...(olderEssays?.notes ?? []), ...fresh(notes, value.notes)], more: { moods: value.more?.moods === true, notes: value.more?.notes === true } });
  }
  // The owner removes one thing of hers: a page she read on her own (`activity`), one of her items (`item`), or the
  // self document of a persona card (`doc`, which keeps its versions). One confirmation for all three; none is a
  // forget. (A mood or a note is removed by a forget: the forget preview.) What is shown is read again afterwards, an
  // open forget preview included.
  function selfConfirmDialog() {
    if (!selfConfirm) return null;
    const { type } = selfConfirm;
    return dialog(t(`selfPanel.confirm.${type}`), [h('p', { key: 'text' }, h('strong', null, String(selfConfirm.text ?? ''))), h('p', { key: 'warning', className: 'bff-muted' }, t(`selfPanel.confirmWarning.${type}`))], [
      button('cardsPanel.cancel', () => setSelfConfirm(null), { className: 'bff-ghost', autoFocus: true, key: 'cancel' }),
      button('selfPanel.confirmDelete', () => run(async () => {
        if (type === 'activity') await request('/self/initiative/delete', { kind: 'activity', id: selfConfirm.id });
        else if (type === 'item') await request('/self/item/delete', { id: selfConfirm.id });
        else await request('/self/doc/clear', { cardId: selfConfirm.cardId });
        setSelfConfirm(null);
        if (selfView) await loadSelf();
        if (forgetPreview) setForgetPreview(await request('/memory/forget-preview', { entityId: forgetPreview.entityId, ids: forgetPreview.ids }));
        setNotice(t('saved'));
      }), { className: 'bff-danger', icon: 'trash', key: 'confirm' })], () => setSelfConfirm(null));
  }
  // Background jobs: the list shows each job's state, result, why one was refused and how telling the person ended.
  function jobsCard() {
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const tone = status => status === 'done' ? 'ok' : ['failed', 'expired'].includes(status) ? 'danger' : ['rejected', 'cancelled'].includes(status) ? 'warn' : 'primary';
    const told = job => { const { state, reason } = jobNotice(job), label = named(`jobs.notice.${state}`, state); return reason ? `${label}（${named(`jobs.reason.${reason}`, reason)}）` : label; };
    return h('section', { className: 'bff-card' },
      cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('sparkles')), h('h2', null, t('jobs.title'))),
        button('refresh', () => run(() => loadJobs()), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('jobs.hint'),
      !jobs ? text('jobs.unavailable') : !jobs.jobs.length ? text('jobs.empty') : h('div', { className: 'bff-table' }, h('table', null,
        h('thead', null, h('tr', null, ...['time', 'job', 'status', 'notice', 'result', 'action'].map(key => h('th', { key, scope: 'col' }, t(`jobs.columns.${key}`))))),
        h('tbody', null, ...jobs.jobs.slice(0, 10).map(job => h('tr', { key: job.id },
          h('td', { style: { whiteSpace: 'nowrap' } }, time(job.createdAt)),
          h('td', null, typeof job.title === 'string' ? job.title : job.capability),
          h('td', null, job.waiting === true ? badge(t('jobs.status.waiting'), 'warn') : badge(named(`jobs.status.${job.status}`, job.status), tone(job.status)),
            job.status === 'running' && Number.isFinite(job.progress?.percent) ? ` ${job.progress.percent}%` : null,
            job.failureCode ? h('span', { className: 'bff-small bff-muted' }, ` ${named(`jobs.code.${job.failureCode}`, job.failureCode)}`) : null),
          h('td', null, told(job)),
          h('td', null, job.result ?? '—'),
          h('td', null, ['queued', 'running'].includes(job.status) ? button('jobs.cancel', () => run(async () => { await request('/jobs/cancel', { id: job.id }); await loadJobs(); }), { className: 'bff-ghost bff-sm' }) : null)))))));
  }
  // Channels: one card for every channel the API lists (what its bridge reports, what its declaration says it can carry)
  // with the conversations bound to them; then QQ's own settings and the groups.
  function channels() {
    return h(React.Fragment, null,
      h('section', { className: 'bff-card' }, h('h2', null, t('bindingsTitle')),
        data.channels.length ? h('div', null, ...data.channels.map(channel => h('div', { className: 'bff-list-row', key: channel.id },
          h('span', { className: 'bff-tile' }, icon('channels')),
          h('div', { className: 'bff-grow' }, h('div', { className: 'bff-row' }, h('strong', null, channel.name || channel.id), h('code', { className: 'bff-subtle' }, channel.id)),
            h('p', { className: 'bff-small bff-muted' }, `${t(channel.enabled ? 'enabled' : 'disabled')} · ${t('boundStreams')}: ${channel.boundStreams}`),
            channelFeatures(channel) ? h('p', { className: 'bff-small bff-muted' }, channelFeatures(channel)) : null),
          badge(t(channelStatus(channel)), channelTone(channel), h('span', { className: 'bff-dot' }))))) : text('noChannels'),
        h('h3', null, t('bindings')),
        data.bindings.length ? h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['source', 'conversation', 'person', 'audience'].map(key => h('th', { key, scope: 'col' }, t(key))))),
          h('tbody', null, ...data.bindings.map((binding, index) => h('tr', { key: `${binding.sourceId}:${index}` },
            // A private conversation's ID carries account numbers on any channel: it is not shown.
            ...['sourceId', 'conversationId', 'personId', 'audience'].map(key => h('td', { key, className: key === 'personId' ? 'bff-mono' : '' }, binding.audience === 'private' && key === 'conversationId' ? t('privateConversation') : String(binding.personId ?? '').startsWith('group:') && ['conversationId', 'personId'].includes(key) ? t('groups.conversation') : String(binding[key] ?? '—')))))))) : text('noBindings')),
      qqSettings(),
      wechatSettings(),
      groupsCard());
  }
  // Background: the content service's jobs, and the background consolidation (read on its button, as before).
  function background() {
    return h(React.Fragment, null, jobsCard(), consolidationCard());
  }
  // Initiative: waking, its log, reaching out, and the runs she was asked to start (with "try it on me").
  function initiative() {
    return h(React.Fragment, null, ...wakeCards(), initiationCard());
  }
  function modelSettings() {
    const model = data.model;
    const allowed = ['deepseek-flash', 'deepseek-v4-pro'].includes(modelName.trim());
    return h('section', { className: 'bff-card' }, cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('cpu')), h('h2', null, t('model')))),
      statusLine(t(`modelStatus.${model.status}`), model.status === 'verified' ? 'ok' : model.status === 'error' ? 'danger' : model.status === 'unconfigured' ? 'warn' : 'primary'),
      text('modelHint'),
      model.lastTest && h('p', { className: 'bff-small' }, `${t('modelLastTest')}: ${time(model.lastTest.at)} · ${t(model.lastTest.ok ? 'modelTestPassed' : 'modelTestFailed')}`),
      h('form', { onSubmit: event => { event.preventDefault(); if (!data.world.paused || !['deepseek-flash', 'deepseek-v4-pro'].includes(modelName.trim())) return; void run(async () => {
        const payload = modelPayload(modelName, apiKeyInput.current?.value || '');
        if (apiKeyInput.current) apiKeyInput.current.value = '';
        await request('/model', payload);
        await load(); setNotice(t('saved'));
      }); } },
      h('div', { className: 'bff-form-grid' },
        h('label', null, h('span', null, t('modelName')), h('input', { value: modelName, disabled: busy, required: true, pattern: 'deepseek-(flash|v4-pro)', autoComplete: 'off', spellCheck: false,
          onChange: event => setModelName(event.target.value) })),
        h('label', null, h('span', null, t('modelApiKey')), h('input', { ref: apiKeyInput, type: 'password', disabled: busy, autoComplete: 'off', spellCheck: false, autoCapitalize: 'none' }))),
      text(model.configured ? 'modelKeyKeep' : 'modelKeyRequired'), text('modelKeyPrivacy'),
      !data.world.paused && alert('warn', t('modelPauseRequired')),
      h('button', { type: 'submit', disabled: busy || !data.world.paused || !allowed }, icon('save'), t('modelSave'))),
      h('hr'),
      text('modelTestHint'),
      h('div', { className: 'bff-actions' }, button('modelTest', () => run(async () => {
        const result = await request('/model/test', {});
        if (typeof result?.ok !== 'boolean' || typeof result.model !== 'string') throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
        await load(); setNotice(t(result.ok ? 'modelTestPassed' : 'modelTestFailed'));
      }), { disabled: busy || !model.configured, icon: 'sparkles' })));
  }
  // Whether everyday chat thinks: the world's setting in Authority (GET /world `conversation`), off by default. Runs she
  // starts herself, runs with a background result, consolidation and the diary think whatever it says. No pause needed.
  function thinkingCard() {
    const known = typeof data.conversation?.chatThinking === 'boolean', on = data.conversation?.chatThinking === true;
    return h('section', { className: 'bff-card' }, cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('sparkles')), h('h2', null, t('thinking.title')))),
      known && statusLine(t(on ? 'thinking.on' : 'thinking.off'), on ? 'primary' : 'ok'),
      text('thinking.hint'),
      !known ? text('thinking.unavailable') : h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', checked: on, disabled: busy, onChange: event => {
        const chatThinking = event.target.checked;
        void run(async () => { await request('/conversation/settings', { chatThinking }); await load(); setNotice(t('saved')); });
      } }), h('span', null, t('thinking.label'))));
  }
  // Provider keys: one row per provider the gateway really has (DeepSeek, then each adapter, then this host). A key can
  // be stored or cleared, never shown: the listing says only whether one is set. Each row also says which capabilities
  // the provider serves now and whether a call to it would be sent now (a gateway of an older release says neither).
  function providerKeys() {
    const head = cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('lock')), h('h2', null, t('providerKeys.title'))));
    if (!providers) return h('section', { className: 'bff-card' }, head, text('providerKeys.unavailable'));
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const state = item => item.managed === 'local' ? badge(t('providerKeys.noKey')) : badge(t(item.configured ? 'providerKeys.configured' : 'providerKeys.missing'), item.configured ? 'ok' : 'warn');
    // Not configured is already the badge before it; any other reason (paused, the day's cap) is said here.
    const available = item => item.available === true ? badge(t('providerKeys.available'), 'ok')
      : item.available === false && item.unavailable !== 'not_configured' ? badge(`${t('providerKeys.notAvailable')}: ${named(`quotaPanel.reason.${item.unavailable}`, item.unavailable ?? '')}`, 'danger') : null;
    const serves = item => Array.isArray(item.capabilities) ? h('span', { className: 'bff-small bff-muted', style: { flexBasis: '100%' } },
      item.capabilities.length ? `${t('providerKeys.serves')}: ${item.capabilities.map(entry => named(`quotaPanel.rows.${entry.id}`, entry.title)).join(' · ')}` : t('providerKeys.servesNone')) : null;
    const row = { className: 'bff-list-row', style: { flexWrap: 'wrap' } };
    return h('section', { className: 'bff-card' }, head, text('providerKeys.hint'),
      ...providers.map(item => item.managed === 'model' || item.managed === 'local'
        ? h('div', { ...row, key: item.id }, h('strong', null, item.managed === 'local' ? t('providerKeys.local') : item.title), state(item), available(item), h('span', { className: 'bff-small bff-muted' }, t(item.managed === 'local' ? 'providerKeys.localManaged' : 'providerKeys.modelManaged')), serves(item))
        : h('div', { ...row, key: item.id }, h('strong', null, item.title), state(item), available(item),
          h('form', { style: { flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'flex-end' }, onSubmit: event => { event.preventDefault(); void run(async () => {
            const input = providerInputs.current[item.id], payload = providerKeyPayload(item.id, input?.value);
            if (input) input.value = '';
            await request('/providers/key', payload);
            await loadProviders(); setNotice(t('saved'));
          }); } },
          h('label', null, h('span', null, t('providerKeys.key')), h('input', { ref: node => { providerInputs.current[item.id] = node; }, type: 'password', required: true, disabled: busy, autoComplete: 'off', spellCheck: false, autoCapitalize: 'none' })),
          h('div', { className: 'bff-actions' },
            h('button', { type: 'submit', disabled: busy }, icon('save'), t(item.configured ? 'providerKeys.replace' : 'providerKeys.save')),
            item.configured && (providerClear === item.id
              ? button('providerKeys.clearConfirm', () => run(async () => { await request('/providers/clear', { provider: item.id }); await loadProviders(); setNotice(t('saved')); }), { className: 'bff-danger', icon: 'trash' })
              : button('providerKeys.clear', () => setProviderClear(item.id), { className: 'bff-ghost', icon: 'trash' })))), serves(item))));
  }
  const validMemory = value => value && typeof value.entityId === 'string' && Array.isArray(value.items) && Array.isArray(value.diaries);
  async function loadMemory(filter = memoryFilter) {
    const value = await request('/memory', undefined, token, filter ? { person: filter } : undefined);
    if (!validMemory(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    setMemory({ ...value, diariesMore: !filter && value.diaries.length >= DIARY_PAGE });
  }
  // The next (older) page of the same filter, appended to what is shown: items or diaries, each list paged by its own
  // oldest revision. Authority pages both lists with the one cursor and says `more` only for the items; a full page of
  // diaries (its default page size) means older ones may remain. Only the list asked for is taken from the answer, so
  // neither list gets a gap.
  async function loadMoreMemory(list = 'items') {
    const oldest = memory[list].map(entry => entry.revision).filter(Number.isFinite);
    if (!oldest.length) return;
    const value = await request('/memory', undefined, token, { ...(memoryFilter ? { person: memoryFilter } : {}), beforeRevision: Math.min(...oldest) });
    if (!validMemory(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
    const shown = new Set(memory[list].map(entry => entry.id)), added = value[list].filter(entry => !shown.has(entry.id));
    setMemory(list === 'items' ? { ...memory, items: [...memory.items, ...added], more: value.more === true }
      : { ...memory, diaries: [...memory.diaries, ...added], diariesMore: value.diaries.length >= DIARY_PAGE });
  }
  function dialog(title, body, actions, onCancel) {
    // Modal confirmation: backdrop click and Escape cancel unless a request is running.
    return h('div', { className: 'bff-overlay', onClick: event => { if (event.target === event.currentTarget && !busy) onCancel(); } },
      h('section', { className: 'bff-dialog', role: 'alertdialog', 'aria-modal': true, 'aria-labelledby': 'bff-dialog-title' },
        h('h3', { id: 'bff-dialog-title' }, title), ...body, h('div', { className: 'bff-actions' }, ...actions)));
  }
  // Background consolidation (the digests and extracted facts), read on its button; counts and opaque labels only.
  function consolidationCard() {
    const validConsolidation = value => value && Array.isArray(value.streams) && Array.isArray(value.staleDigestIds) && Number.isFinite(value.calls) && Number.isFinite(value.limits?.perDay) && Number.isFinite(value.limits?.perStreamPerDay);
    const refused = counts => Object.values(counts?.rejected || {}).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
    return h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('consolidation.title')),
      button('consolidation.read', () => run(async () => { const value = await request('/memory/consolidation'); if (!validConsolidation(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' }); setConsolidation(value); }), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('consolidation.hint'),
      consolidation && h(React.Fragment, null,
        consolidation.paused === 'spend' || consolidation.paused === 'daily' ? alert('warn', t(`consolidation.paused.${consolidation.paused}`)) : null,
        consolidation.staleDigestIds.length ? alert('warn', `${t('consolidation.stale')}: ${consolidation.staleDigestIds.length}`) : null,
        h('p', { className: 'bff-small bff-muted' }, `${t('consolidation.today')} (${consolidation.day}): ${consolidation.calls} / ${consolidation.limits.perDay} · ${t('consolidation.perConversation')}: ${consolidation.limits.perStreamPerDay} · ${t('consolidation.lastRun')}: ${consolidation.lastCommittedAt ? time(consolidation.lastCommittedAt) : '—'}`),
        h('p', { className: 'bff-small bff-muted' }, `${t('consolidation.extracted')}: ${consolidation.extracted?.accepted ?? 0} · ${t('consolidation.refused')}: ${refused(consolidation.extracted)}`),
        // An older Authority counts intents within `extracted` and sends no `extractedIntents`: no line rather than a fake zero.
        consolidation.extractedIntents ? h('p', { className: 'bff-small bff-muted' }, `${t('consolidation.extractedIntents')}: ${consolidation.extractedIntents.accepted ?? 0} · ${t('consolidation.refused')}: ${refused(consolidation.extractedIntents)}`) : null,
        consolidation.streams.length ? h('div', { className: 'bff-table bff-scroll' }, h('table', null,
          h('thead', null, h('tr', null, ...['peoplePanel.person', 'consolidation.behind', 'consolidation.waiting', 'consolidation.callsToday', 'consolidation.digests', 'consolidation.skipped', 'consolidation.lastRun'].map(key => h('th', { key, scope: 'col' }, t(key))))),
          h('tbody', null, ...consolidation.streams.map(row => h('tr', { key: row.stream },
            h('td', null, row.owner ? badge(t('peoplePanel.owner'), 'primary', icon('star')) : h('code', null, row.person)),
            ...[row.behind?.observations, row.waiting, row.calls, row.digests, row.skipped].map((value, index) => h('td', { key: index, className: 'bff-mono' }, String(value ?? 0))),
            h('td', null, row.lastAt ? time(row.lastAt) : '—')))))) : null));
  }
  function memories() {
    const mutate = (path, payload) => run(async () => { await request(path, payload); await loadMemory(); setNotice(t('saved')); });
    // (Her moods and notes that may still speak of it are listed by ID: their words come from the wake-up page.)
    const previewOf = async ids => { const value = await request('/memory/forget-preview', { entityId: memory.entityId, ids }); if (Array.isArray(value?.mentionInitiative) && value.mentionInitiative.length) await loadWake(); setForgetPreview(value); };
    const preview = id => button('memoryForgetPreview', () => run(() => previewOf([id])), { className: 'bff-danger-ghost bff-sm', icon: 'trash' });
    // Read-only provenance: whose item it is (opaque label, as on the people page) and where it came from.
    // A group digest belongs to its group, which is nobody: it says so instead of a person's label.
    const belongs = item => item.personIsSelf === true ? badge(t('selfPanel.hers'), 'primary') : item.scope?.kind === 'group' ? badge(t('groups.conversation')) : item.personIsOwner ? badge(t('peoplePanel.owner'), 'primary', icon('star')) : item.personLabel ? h('code', null, item.personLabel) : badge(t('memoryPanel.unowned'));
    const origin = item => {
      const role = ['user', 'assistant', 'external'].includes(item.source?.role) ? t(`memoryPanel.role.${item.source.role}`) : null;
      const proposal = /^(fact|experience|appraisal|learning|self|intent)\./.test(item.source?.proposal || '') ? t(`memoryPanel.proposal.${item.source.proposal.split('.')[0]}`) : null;
      const machine = ['digest', 'extracted', 'reflection'].includes(item.source?.machine) ? t(`memoryPanel.machine.${item.source.machine}`) : null;
      const parts = [role, proposal, machine, typeof item.source?.channel === 'string' ? item.source.channel : null].filter(Boolean);
      return h('p', { className: 'bff-small bff-muted' }, `${t('memoryPanel.source')}: ${parts.length ? parts.join(' · ') : t('memoryPanel.sourceUnknown')}`);
    };
    // A fact of the same key as another with a different value, marked when two people were merged: to be checked. A hint
    // only: both are used as they are, and a later fact of that key replaces both.
    const conflictMark = item => item.mergeConflict && typeof item.mergeConflict === 'object' && item.status === 'active' ? h('p', { className: 'bff-small' }, badge(t('peoplePanel.merge.conflict'), 'warn'), ` ${t('memoryPanel.mergeConflictHint')}`) : null;
    const owners = memory && Array.isArray(memory.people) ? memory.people.filter(person => /^p-[0-9a-f]{6}$/.test(person?.label)) : [];
    // Read-only: what background consolidation wrote. A digest is machine text, shown with what it covers.
    const isDigest = item => item.kind === 'digest' && item.source?.machine === 'digest';
    // Type filter, applied to what is loaded: a digest and her intents are types of their own; everything else goes by its collection.
    const isIntent = item => item.kind === 'intent' && item.type === 'notes';
    const kindOf = item => isDigest(item) ? 'digest' : isIntent(item) ? 'intent' : String(item.type);
    // An intent: whose it is (the owner badge above), the Beijing day it is due and its state as Authority reports it.
    const intentLine = item => isIntent(item) ? h('p', { className: 'bff-small' }, `${t('memoryPanel.intentDue')}: ${typeof item.dueDate === 'string' && item.dueDate ? item.dueDate : t('memoryPanel.intentNoDue')} · ${t('memoryPanel.intentState')}: ${['open', 'done', 'expired'].includes(item.state) ? t(`memoryPanel.intentStates.${item.state}`) : String(item.state ?? '')}`) : null;
    // Which tab lists an item: a digest under digests; her notes on herself made in conversation under their own tab; her
    // items from the nightly reflection only in her self-knowledge (read there); everything else under facts and records.
    const tabOf = item => isDigest(item) ? 'digests' : item.personIsSelf === true ? (item.source?.machine === 'reflection' ? null : 'selfNotes') : 'facts';
    const listed = tab => memory ? memory.items.filter(item => tabOf(item) === tab) : [];
    const kinds = memory ? [...MEMORY_KINDS, ...new Set(listed('facts').map(kindOf).filter(kind => !MEMORY_KINDS.includes(kind)))] : MEMORY_KINDS;
    const shownKind = kinds.includes(memoryKind) ? memoryKind : 'all';
    // A type this page has no name for is shown as it is.
    const kindLabel = kind => ['all', ...MEMORY_KINDS, 'digest', 'appraisals'].includes(kind) ? t(`memoryPanel.kind.${kind}`) : kind;
    const pickKind = kind => { setMemoryKind(kind); try { sessionStorage.setItem(MEMORY_KIND_KEY, kind); } catch {} };
    const pageTab = MEMORY_TABS.includes(memoryTab) ? memoryTab : 'facts';
    const shownItems = pageTab === 'facts' ? listed('facts').filter(item => shownKind === 'all' || kindOf(item) === shownKind) : listed(pageTab);
    // A persona card by its name: from the card library or her self-knowledge when either was read, else its ID.
    const cardName = id => cards?.cards.find(card => card.id === id)?.title || selfView?.cards.find(card => card.cardId === id)?.title || id;
    const covered = item => isDigest(item) && Number.isFinite(item.fromAt) && Number.isFinite(item.toAt) && Array.isArray(item.derivedFrom)
      ? h('p', { className: 'bff-small bff-muted' }, `${t('memoryPanel.covers')}: ${time(item.fromAt)} – ${time(item.toAt)} · ${t('memoryPanel.lines')}: ${item.derivedFrom.length}`) : null;
    // The observations behind one machine-written item: read on click, kept only in this page's state.
    const readSources = item => button('memoryPanel.showSources', () => run(async () => {
      const value = await request('/memory/sources', undefined, token, { id: item.id });
      if (!Array.isArray(value?.sources)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
      setMemorySources({ ...memorySources, [item.id]: value.sources });
    }), { className: 'bff-ghost bff-sm', icon: 'eye' });
    const sourceLines = item => Array.isArray(memorySources[item.id]) ? h('div', null, ...memorySources[item.id].map((line, index) => h('p', { key: index, className: 'bff-small', style: { whiteSpace: 'pre-wrap' } },
      `${['user', 'assistant', 'external'].includes(line.role) ? t(`memoryPanel.role.${line.role}`) : ''} · ${time(line.at)}: ${line.forgotten ? t('memoryPanel.sourceForgotten') : line.text}`))) : null;
    // The quote she noted is not word for word in the observation it cites: marked, with the source one click away.
    const looseQuote = item => item.evidence?.quoteVerbatim === false;
    // Her diaries of the current format (body.v 2), one card a Beijing day: the private one, and the open ones, each
    // written for one person (shown with whose it is). Any other diary is of the old format.
    const dated = diary => diary.v === 2 && typeof diary.day === 'string' && (diary.kind === 'private' || diary.kind === 'open');
    const kindKey = diary => diary.kind === 'open' ? 'diaryPanel.open' : 'diaryPanel.private';
    const diaryDays = memory ? [...new Set(memory.diaries.filter(dated).map(diary => diary.day))].sort().reverse() : [];
    // The persona card a diary was written under: its name, or its id once the card is gone.
    const diaryCard = diary => badge(`${t('diaryPanel.card')}: ${typeof diary.cardTitle === 'string' && diary.cardTitle ? diary.cardTitle : diary.cardId}`);
    const diaryLine = id => { const diary = memory?.diaries.find(entry => entry.id === id); return diary ? `${diary.day || ''} ${dated(diary) ? t(kindKey(diary)) : t('diaryPanel.legacy')}: ${String(diary.text || '').slice(0, 80)}` : id; };
    // The open diary: who gets one (the owner alone until the list is changed), and each listed person's passcode.
    // A passcode is never listed; a new one is shown here once, right after it is made.
    const validOpenDiary = value => value && Array.isArray(value.people) && value.people.every(person => typeof person?.personId === 'string' && typeof person.label === 'string');
    const loadOpenDiary = async () => { const value = await request('/diary/open'); if (!validOpenDiary(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' }); setOpenDiary(value); };
    const openDiaryCard = h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('openDiary.title')),
      button('openDiary.read', () => run(loadOpenDiary), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('openDiary.hint'),
      openDiaryCode && alert('info', `${t('openDiary.newCode')} ${openDiaryCode.owner ? t('peoplePanel.owner') : openDiaryCode.label}: ${openDiaryCode.code}`, { key: 'code' }),
      openDiary && h('div', { className: 'bff-table' }, h('table', null,
        h('thead', null, h('tr', null, ...['peoplePanel.person', 'openDiary.listed', 'openDiary.code', 'openDiary.written', 'openDiary.lastDay', 'openDiary.action'].map(key => h('th', { key, scope: 'col' }, t(key))))),
        h('tbody', null, ...openDiary.people.map(person => h('tr', { key: person.label },
          h('td', null, person.owner ? badge(t('peoplePanel.owner'), 'primary', icon('star')) : h('code', null, person.label)),
          h('td', null, h('input', { type: 'checkbox', name: 'openDiaryListed', 'aria-label': t('openDiary.listed'), checked: person.listed === true, disabled: busy,
            onChange: event => { const listed = event.target.checked; return run(async () => { const value = await request('/diary/open/listed', { personId: person.personId, listed }); if (!validOpenDiary(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' }); setOpenDiary(value); setOpenDiaryCode(null); setNotice(t('saved')); }); } })),
          h('td', null, person.hasCode ? `${t('openDiary.hasCode')}${Number.isFinite(person.codeAt) ? ` · ${time(person.codeAt)}` : ''}` : '—'),
          h('td', { className: 'bff-mono' }, String(person.diaries ?? 0)),
          h('td', null, person.lastDay || '—'),
          h('td', null, person.listed === true ? button('openDiary.reset', () => run(async () => {
            const value = await request('/diary/open/code', { personId: person.personId });
            if (typeof value?.code !== 'string') throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
            setOpenDiaryCode({ label: person.label, owner: person.owner === true, code: value.code }); await loadOpenDiary();
          }), { className: 'bff-ghost bff-sm', icon: 'refresh' }) : null)))))));
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    // How her last reflection went: counts, what became of the self document, and why entries were refused (codes).
    const reflected = last => !last ? '' : ` · ${t('selfPanel.last')} ${last.day ?? ''}: ${t('selfPanel.added')} ${last.added ?? 0} · ${t('selfPanel.refreshed')} ${last.refreshed ?? 0} · ${t('selfPanel.dropped')} ${last.dropped ?? 0}`
      + (last.doc ? ` · ${t('selfPanel.doc')}: ${named(`selfPanel.rejected.${last.doc}`, last.doc)}` : '')
      + (Object.keys(last.rejected ?? {}).length ? ` · ${t('consolidation.refused')}: ${Object.entries(last.rejected).map(([code, count]) => `${named(`selfPanel.rejected.${code}`, code)} ×${count}`).join('、')}` : '');
    // Where an item or a version came from: her own, the chats with one person (the opaque label the people page uses), mixed.
    const originOf = item => item.origin === undefined ? '' : ` · ${t('selfPanel.columns.origin')} ${t(`selfPanel.origin.${item.origin}`)}${item.origin === 'person' ? ` ${item.personIsOwner === true ? t('peoplePanel.owner') : item.person}` : ''}`;
    // What she keeps for herself, persona card by persona card: her items (a curiosity, something she wants to do, a
    // view), her self document with the versions it replaced, the owner's lock. Read on request, like the status above.
    // Her self document goes into the persona editor as a draft (added to "identity"); nothing is saved until the owner saves there.
    const raise = card => run(async () => {
      const library = card.current ? null : cards ?? await loadCards(), base = card.current ? data.persona.value : library.cards.find(entry => entry.id === card.cardId)?.persona;
      if (!base) throw Object.assign(new Error('revision_conflict'), { code: 'revision_conflict' });
      const fresh = personaDraft(base);
      setCardEdit(card.cardId); setCardMeta(null); setDraft({ ...fresh, identity: [fresh.identity, card.doc.text].filter(Boolean).join('\n') }); setPersonaPreview(null);
      go('persona'); setNotice(t('selfPanel.raised'));
    });
    // Her self-knowledge, persona card by persona card, read as one document: the self document, then her items in the
    // order Authority lists them, each with its delete; the owner's lock, "raise into the persona", clear, the versions
    // it replaced (folded). Then what she read on her own, a page at a time. Read on request.
    const activities = [...(selfView?.activities ?? []), ...(olderActivities?.items ?? [])];
    const selfDocView = h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('selfPanel.title')),
      button('selfPanel.read', () => run(loadSelf), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('selfPanel.hint'),
      selfView && h(React.Fragment, null,
        h('p', { className: 'bff-small bff-muted' }, `${t('selfPanel.reflection')}: ${t('selfPanel.lastDay')} ${selfView.reflection.lastDay ?? '—'} · ${t('selfPanel.skipped')} ${selfView.reflection.skipped}${reflected(selfView.reflection.last)}`),
        ...selfView.cards.map(card => h('article', { key: card.cardId, className: 'bff-stack-sm bff-selfdoc' },
          h('div', { className: 'bff-actions' }, badge(`${t('diaryPanel.card')}: ${card.title || card.cardId}`), card.current ? badge(t('selfPanel.current'), 'primary') : null, card.locked ? badge(t('selfPanel.locked'), 'warn') : null),
          card.doc ? h('p', { style: { whiteSpace: 'pre-wrap' } }, card.doc.text) : h('p', { className: 'bff-muted' }, t(Number.isFinite(card.clearedAt) ? 'selfPanel.docCleared' : 'selfPanel.docEmpty')),
          card.doc?.origin ? h('p', { className: 'bff-small bff-muted' }, `${t('selfPanel.doc')}${originOf(card.doc)}`) : null,
          ...card.items.map(item => h('div', { key: item.id, className: 'bff-list-row' },
            h('div', { className: 'bff-grow' }, h('p', { style: { whiteSpace: 'pre-wrap' } }, item.text),
              h('p', { className: 'bff-small bff-muted' }, `${named(`selfPanel.kind.${item.kind}`, item.kind)} · ${named(`selfPanel.state.${item.state}`, item.state)} · ${t('selfPanel.columns.source')} ${named(`selfPanel.source.${item.sourceType}`, String(item.sourceType ?? '—'))} · ${t('selfPanel.columns.refreshed')} ${item.refreshCount ?? 0} · ${t('selfPanel.columns.freshened')} ${time(item.refreshedAt ?? item.at)}${originOf(item)}`,
                item.share ? h(React.Fragment, null, ' ', badge(t('selfPanel.share'))) : null,
                item.taint ? h(React.Fragment, null, ' ', badge(t('selfPanel.taint'), 'warn')) : null)),
            button('selfPanel.delete', () => setSelfConfirm({ type: 'item', id: item.id, text: item.text }), { className: 'bff-danger-ghost bff-sm', icon: 'trash' }))),
          !card.doc && !card.items.length ? text('selfPanel.noItems') : null,
          h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', name: 'selfDocLocked', checked: card.locked, disabled: busy, onChange: event => { const locked = event.target.checked; void run(async () => { await request('/self/doc/lock', { cardId: card.cardId, locked }); await loadSelf(); setNotice(t('saved')); }); } }), h('span', null, t('selfPanel.lock'))),
          card.doc ? h('div', { className: 'bff-actions' },
            button('selfPanel.raise', () => raise(card), { className: 'bff-ghost bff-sm', icon: 'note' }),
            button('selfPanel.clear', () => setSelfConfirm({ type: 'doc', cardId: card.cardId, text: card.doc.text }), { className: 'bff-danger-ghost bff-sm', icon: 'trash' })) : null,
          // Each earlier version with what the next one changed in it (the part that went, the part that came).
          card.versions.length ? h('details', { className: 'bff-fold' }, h('summary', null, `${t('selfPanel.versions')} (${card.versions.length})`),
            ...card.versions.map((version, index) => { const next = index === 0 ? card.doc : card.versions[index - 1], change = next ? textChange(version.text, next.text) : null;
              return h('div', { key: version.id }, h('p', { className: 'bff-small', style: { whiteSpace: 'pre-wrap' } }, `${Number.isFinite(version.at) ? time(version.at) : '—'}: ${version.text}`),
                change && (change.removed || change.added) ? h('p', { className: 'bff-small bff-muted', style: { whiteSpace: 'pre-wrap' } }, `${t('selfPanel.changed')}: − ${change.removed || '—'} · + ${change.added || '—'}`) : null); })) : null)),
        // What she read on her own in her wake-ups: when, where (the host only), what was kept of it (machine-cut
        // outside content) and whether the read was reported done.
        Array.isArray(selfView.activities) ? h(React.Fragment, null, h('h3', null, t('selfPanel.activities')),
          !activities.length ? text('selfPanel.noActivities') : h('div', { className: 'bff-table bff-scroll' }, h('table', null,
            h('thead', null, h('tr', null, ...['time', 'host', 'kept', 'status', 'action'].map(key => h('th', { key, scope: 'col' }, t(`selfPanel.activityColumns.${key}`))))),
            h('tbody', null, ...activities.map(row => h('tr', { key: row.id },
              h('td', { style: { whiteSpace: 'nowrap' } }, time(row.at)),
              h('td', { className: 'bff-mono' }, ['video', 'workshop'].includes(row.kind) ? t(`selfPanel.activityStatus.${row.kind}`) : String(row.host ?? '—')),
              h('td', { style: { whiteSpace: 'pre-wrap' } }, row.title || row.excerpt ? h(React.Fragment, null, h('strong', null, row.title || ''), row.excerpt ? ` ${row.excerpt}` : '') : t('selfPanel.nothingKept')),
              h('td', null, badge(row.kind === 'video' ? t(`selfPanel.activityStatus.${{ done: 'watched', started: 'watching' }[row.status] ?? 'failed'}`) : row.kind === 'workshop' ? t(`selfPanel.activityStatus.${{ done: 'made', started: 'making' }[row.status] ?? 'unmade'}`) : named(`selfPanel.activityStatus.${row.status}`, row.status), row.status === 'done' ? 'ok' : 'warn'), row.code ? h('span', { className: 'bff-small bff-muted' }, ` ${named(row.kind === 'workshop' ? `selfPanel.workshopCode.${row.code}` : `videoPanel.code.${row.code}`, row.code)}`) : null),
              h('td', null, button('selfPanel.delete', () => setSelfConfirm({ type: 'activity', id: row.id, text: [['video', 'workshop'].includes(row.kind) ? t(`selfPanel.activityStatus.${row.kind}`) : row.host, row.title].filter(Boolean).join(' · ') }), { className: 'bff-danger-ghost bff-sm', icon: 'trash' }))))))),
          (olderActivities?.more ?? selfView.activitiesMore) === true ? button('selfPanel.olderActivities', () => run(loadOlderActivities), { className: 'bff-ghost bff-sm' }) : null) : null));
    // Her essays: the moods and notes she wrote when she woke, one list newest first (stored apart, shown together),
    // each with the persona card it was written under. Read from GET /initiative a page at a time; each is removed by
    // a forget (its preview shows the diary and items that go with it).
    // (One listed without an ID, by an older Authority, cannot be removed here.)
    const essays = wake ? [...wake.moods, ...(olderEssays?.moods ?? [])].map(entry => ({ ...entry, recordKind: 'mood' })).concat([...wake.notes, ...(olderEssays?.notes ?? [])].map(entry => ({ ...entry, recordKind: 'note' })))
      .sort((a, b) => (Number.isFinite(b.at) ? b.at : 0) - (Number.isFinite(a.at) ? a.at : 0)) : [];
    const essaysView = h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('memoryPage.tab.essays')),
      button('memoryPage.readEssays', () => run(() => loadWake()), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
      text('memoryPage.essaysHint'),
      wake && (!essays.length ? text('memoryPage.noEssays') : h('div', { className: 'bff-table bff-scroll' }, h('table', null, h('tbody', null, ...essays.map((entry, index) => h('tr', { key: `${entry.recordKind}:${entry.id ?? index}` },
        h('td', { style: { whiteSpace: 'nowrap' } }, time(entry.at)),
        h('td', { style: { whiteSpace: 'pre-wrap' } }, entry.text),
        h('td', null, typeof entry.cardId === 'string' ? badge(`${t('diaryPanel.card')}: ${cardName(entry.cardId)}`) : null),
        h('td', null, typeof entry.id === 'string' ? preview(entry.id) : null))))))),
      wake && ((olderEssays?.more ?? wake.more)?.moods || (olderEssays?.more ?? wake.more)?.notes) ? button('memoryPage.olderEssays', () => run(loadOlderEssays), { className: 'bff-ghost bff-sm' }) : null);
    // The detail pane under the list on a narrow screen: brought into view when an entry is picked there.
    const reveal = () => { try { if (matchMedia('(max-width: 860px)').matches) setTimeout(() => document.getElementById('bff-memory-detail')?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 0); } catch {} };
    const snippet = value => { const line = String(value ?? '').replace(/\s+/g, ' ').trim(); return line.length > 40 ? `${line.slice(0, 40)}…` : line; };
    const dayOf = value => { const date = new Date(value); return Number.isFinite(value) && !Number.isNaN(date.getTime()) ? date.toLocaleDateString() : ''; };
    const itemText = item => item.summary || item.text || `${item.key || ''}: ${item.value || ''}`;
    // A state other than in force: superseded (or what Authority says).
    const itemState = item => item.status && item.status !== 'active' ? badge(named(`memoryPage.status.${item.status}`, String(item.status))) : null;
    const pickRow = (props, picked, ...children) => h('button', { type: 'button', className: 'bff-pick', 'aria-current': picked ? 'true' : undefined, ...props }, ...children);
    const pane = (picked, empty, body) => h('article', { className: 'bff-card bff-memory bff-pane', id: 'bff-memory-detail', key: 'detail', 'aria-live': 'polite' }, picked ? body : h('p', { className: 'bff-muted' }, t(empty)));
    const guide = guideCard('memoryGuide', MEMORY_GUIDE);
    const tabs = h('div', { className: 'bff-actions', role: 'group', 'aria-label': t('memoryPage.tabs') },
      ...MEMORY_TABS.map(id => h('button', { key: id, type: 'button', name: 'memoryTab', className: `${pageTab === id ? 'bff-primary' : 'bff-ghost'} bff-sm`, 'aria-pressed': pageTab === id, onClick: () => setMemoryTab(id) }, t(`memoryPage.tab.${id}`))));
    const readButton = button('memoryReadExplicitly', () => run(loadMemory), { className: 'bff-primary bff-sm', icon: 'eye' });
    // Memory: the compact list on the left, the picked item (the first one until another is picked) whole on the right.
    const item = memory ? shownItems.find(entry => entry.id === memoryPick) || shownItems[0] : null;
    const itemDetail = item => h(React.Fragment, null,
      h('div', { className: 'bff-actions' }, badge(kindLabel(kindOf(item)), 'primary'), itemState(item), item.pinned ? badge(t('memoryPinned'), 'primary', icon('pin')) : null,
        belongs(item), item.visibility === 'public' ? badge(t('memoryPanel.public'), 'ok') : null,
        isDigest(item) ? badge(t('memoryPanel.machineBadge'), 'warn') : item.source?.machine === 'extracted' ? badge(t('memoryPanel.extractedBadge')) : null,
        looseQuote(item) ? badge(t('memoryPanel.looseQuoteBadge'), 'warn') : null),
      h('p', { style: { whiteSpace: 'pre-wrap' } }, itemText(item)),
      // Her feeling is the persona card's it was written under (one without a card is the default card's), never shared:
      // the digest's text above is the same for every card.
      isDigest(item) && typeof item.feeling === 'string' && item.feeling ? h('div', { className: 'bff-stack-sm' },
        h('div', { className: 'bff-actions' }, h('strong', { className: 'bff-small' }, t('memoryPanel.feeling')), badge(`${t('memoryPanel.feelingCard')}: ${cardName(typeof item.cardId === 'string' ? item.cardId : 'card:default')}`, 'primary')),
        h('p', { className: 'bff-small', style: { whiteSpace: 'pre-wrap' } }, item.feeling),
        h('p', { className: 'bff-small bff-muted' }, t('memoryPanel.feelingNote'))) : null,
      looseQuote(item) && typeof item.evidence.quote === 'string' ? h('p', { className: 'bff-small bff-muted', style: { whiteSpace: 'pre-wrap' } }, `${t('memoryPanel.notedQuote')}: ${item.evidence.quote}`) : null,
      intentLine(item), origin(item), conflictMark(item), covered(item), sourceLines(item),
      h('form', { key: `when:${item.id}`, onSubmit: event => { event.preventDefault(); const value = event.currentTarget.elements.eventAt.value; const eventAt = value ? Date.parse(value) : null; if (eventAt !== null && !Number.isFinite(eventAt)) return; void mutate('/memory/retention', { entityId: memory.entityId, id: item.id, eventAt }); } },
        h('label', null, h('span', null, t('memoryEventTime')), h('input', { name: 'eventAt', type: 'datetime-local', disabled: busy, defaultValue: item.eventAt == null ? '' : new Date(item.eventAt - new Date(item.eventAt).getTimezoneOffset() * 60000).toISOString().slice(0, 16) })),
        button('memorySaveEventTime', undefined, { type: 'submit', className: 'bff-secondary bff-sm', icon: 'clock' })),
      h('div', { className: 'bff-actions' },
        button(item.pinned ? 'memoryUnpin' : 'memoryPin', () => mutate('/memory/retention', { entityId: memory.entityId, id: item.id, pinned: !item.pinned }), { className: 'bff-ghost bff-sm', icon: 'pin' }),
        item.source?.machine || looseQuote(item) ? readSources(item) : null,
        isIntent(item) ? button('memoryPanel.intentDelete', () => setIntentConfirm({ id: item.id, text: item.text }), { className: 'bff-danger-ghost bff-sm', icon: 'trash' }) : null,
        item.visibility !== 'public' && item.kind !== 'inner' && item.kind !== 'digest' && !isIntent(item) && item.personIsSelf !== true && button('memoryPublicAuthorize', () => mutate('/memory/public', { entityId: memory.entityId, id: item.id }), { className: 'bff-ghost bff-sm', icon: 'shield' }),
        preview(item.id)));
    const memoryView = h(React.Fragment, null,
      h('section', { className: 'bff-card' }, cardHead(h('h2', null, t(`memoryPage.tab.${pageTab}`)),
        readButton,
        // Who has not yet confirmed that their own files of the forgotten content are gone (Authority's confirmation table).
        button('memoryCleanupRefresh', () => run(async () => {
          const pending = (await request('/memory/cleanup/status')).jobs.filter(job => job.status === 'pending');
          const label = party => party === 'content' ? t('memoryCleanupPartyContent') : `${t(party.startsWith('bridge:') ? 'memoryCleanupPartyBridge' : 'memoryCleanupPartyExecutor')} ${party.slice(party.indexOf(':') + 1)}`;
          const waiting = [...new Set(pending.flatMap(job => job.parties.filter(party => !party.confirmed).map(party => label(party.party))))];
          setNotice(pending.length ? `${t('memoryCleanupPending')} ${t('memoryCleanupWaiting')}${waiting.join(' / ') || '—'}` : t('memoryCleanupComplete'));
        }), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
        alert('info', t('memoryPrivacy')), text('memoryLifecycle'),
        memory && h('p', { className: 'bff-small bff-muted' }, `${t('memoryEntity')}: `, h('code', null, memory.entityId)),
        memory && h('label', null, h('span', null, t('memoryPanel.filter')), h('select', { name: 'memoryFilter', value: memoryFilter, disabled: busy, onChange: event => { const value = event.target.value; setMemoryFilter(value); void run(() => loadMemory(value)); } },
          h('option', { value: '' }, t('memoryPanel.all')),
          ...owners.map(person => h('option', { key: person.label, value: person.label }, `${person.owner ? t('peoplePanel.owner') : person.label} (${person.items})`)),
          memory.unowned > 0 || memoryFilter === 'none' ? h('option', { value: 'none' }, `${t('memoryPanel.unowned')} (${memory.unowned || 0})`) : null)),
        memory && h('p', { className: 'bff-small bff-muted' }, `${t('memoryPanel.shown')}: ${listed(pageTab).length}`),
        pageTab === 'digests' ? text('memoryPage.digestsHint') : pageTab === 'selfNotes' ? text('memoryPage.selfNotesHint') : null,
        memory && pageTab === 'facts' && h('div', { className: 'bff-actions', role: 'group', 'aria-label': t('memoryPanel.kindFilter') },
          ...['all', ...kinds].map(kind => h('button', { key: kind, type: 'button', name: 'memoryKind', className: `${shownKind === kind ? 'bff-primary' : 'bff-ghost'} bff-sm`, 'aria-pressed': shownKind === kind, onClick: () => pickKind(kind) }, kindLabel(kind))))),
      memory && (listed(pageTab).length ? h('div', { className: 'bff-split' },
        h('div', { className: 'bff-pick-list', role: 'list', 'aria-label': t(`memoryPage.tab.${pageTab}`) },
          shownKind !== 'all' && !shownItems.length ? h('p', { className: 'bff-muted bff-pick-empty' }, t('memoryPanel.kindEmpty')) : null,
          ...shownItems.map(entry => pickRow({ key: entry.id, name: 'memoryItem', onClick: () => { setMemoryPick(entry.id); reveal(); } }, entry === item,
            badge(kindLabel(kindOf(entry)), 'primary'), belongs(entry), h('span', { className: 'bff-pick-text' }, snippet(itemText(entry))),
            h('span', { className: 'bff-pick-date' }, dayOf(entry.eventAt ?? entry.recordedAt)))),
          memory.more === true && h('div', { className: 'bff-pick-more' }, button('memoryPanel.loadMore', () => run(() => loadMoreMemory('items')), { className: 'bff-secondary bff-sm', icon: 'down' }))),
        pane(item, 'memoryPage.pickItem', item && itemDetail(item)))
        : h(React.Fragment, null, h('div', { className: 'bff-empty' }, icon('memory'), h('p', null, t('memoryEmpty'))),
          memory.more === true && h('div', { className: 'bff-pick-more' }, button('memoryPanel.loadMore', () => run(() => loadMoreMemory('items')), { className: 'bff-secondary bff-sm', icon: 'down' })))));
    // Diaries: one row a Beijing day (private and open ones together), then the old-format diaries one by one.
    const diaryRows = memory ? [...diaryDays.map(day => ({ key: `day:${day}`, day, diaries: memory.diaries.filter(diary => dated(diary) && diary.day === day) })),
      ...memory.diaries.filter(diary => !dated(diary)).map(diary => ({ key: `id:${diary.id}`, legacy: diary }))] : [];
    const diaryRow = diaryRows.find(row => row.key === diaryPick) || diaryRows[0] || null;
    const legacyLabel = diary => t(diary.kind === 'private' ? 'memoryPrivateDiary' : diary.status === 'published' ? 'memoryPublishedDiary' : 'memoryPublicDraft');
    const diaryDetail = row => row.legacy
      ? h(React.Fragment, null,
        h('div', { className: 'bff-actions' }, badge(legacyLabel(row.legacy), row.legacy.kind === 'private' ? '' : 'primary', icon('note')),
          badge(t(row.legacy.kind === 'private' ? 'diaryPanel.legacy' : 'diaryPanel.legacyPublic'))),
        h('p', { style: { whiteSpace: 'pre-wrap' } }, row.legacy.text),
        h('div', { className: 'bff-actions' },
          row.legacy.kind === 'public' && row.legacy.status === 'draft' && button('memoryPublishDraft', () => mutate('/diary/publish', { entityId: memory.entityId, id: row.legacy.id }), { className: 'bff-sm', icon: 'check' }),
          preview(row.legacy.id)))
      : h(React.Fragment, null, h('h3', null, `${t('diaryPanel.day')} ${row.day}`),
        ...row.diaries.map(diary => h('div', { key: diary.id, className: 'bff-stack-sm' },
          h('div', { className: 'bff-actions' }, badge(t(kindKey(diary)), diary.kind === 'open' ? 'ok' : '', icon('note')),
            diary.kind === 'open' ? h(React.Fragment, null, h('span', { className: 'bff-small bff-muted' }, t('diaryPanel.for')), belongs(diary)) : null, diaryCard(diary)),
          h('p', { style: { whiteSpace: 'pre-wrap' } }, diary.text),
          h('div', { className: 'bff-actions' }, preview(diary.id)))));
    const diaryView = h(React.Fragment, null,
      h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('memoryPage.diaryTitle')), readButton),
        memory && memoryFilter ? alert('info', t('memoryPage.diaryFiltered')) : null),
      memory && !memoryFilter && (diaryRows.length ? h('div', { className: 'bff-split' },
        h('div', { className: 'bff-pick-list', role: 'list', 'aria-label': t('memoryPage.tab.diary') },
          ...diaryRows.map(row => { const open = row.diaries ? row.diaries.filter(diary => diary.kind === 'open').length : 0, first = row.legacy ?? row.diaries.find(diary => diary.kind === 'private') ?? row.diaries[0];
            return pickRow({ key: row.key, name: 'diaryItem', onClick: () => { setDiaryPick(row.key); reveal(); } }, row === diaryRow,
              h('span', { className: 'bff-pick-date bff-pick-day' }, row.day ?? (row.legacy.day || dayOf(row.legacy.at))),
              row.legacy ? badge(t('memoryPage.legacyShort'))
                : h(React.Fragment, null, row.diaries.some(diary => diary.kind === 'private') ? badge(t('diaryPanel.private')) : null, open ? badge(`${t('diaryPanel.open')} ×${open}`, 'ok') : null),
              h('span', { className: 'bff-pick-text' }, snippet(first?.text))); }),
          memory.diariesMore === true && h('div', { className: 'bff-pick-more' }, button('memoryPage.loadMoreDiaries', () => run(() => loadMoreMemory('diaries')), { className: 'bff-secondary bff-sm', icon: 'down' }))),
        pane(diaryRow, 'memoryPage.pickDiary', diaryRow && diaryDetail(diaryRow)))
        : h('div', { className: 'bff-empty' }, icon('note'), h('p', null, t('memoryPage.noDiaries')))),
      openDiaryCard);
    return h(React.Fragment, null,
      // One count per category, named like its tab and counted the way it lists (the world read's `counts.memory`;
      // an older Authority sends none: a dash).
      h('div', { className: 'bff-grid' }, ...MEMORY_TABS.map(key => h('dl', { key, className: 'bff-card bff-stat' },
        h('dt', null, icon(MEMORY_TAB_ICONS[key]), t(`memoryPage.tab.${key}`)), h('dd', null, Number.isSafeInteger(data.counts.memory?.[key]) ? String(data.counts.memory[key]) : '—')))),
      guide, tabs,
      pageTab === 'diary' ? diaryView : pageTab === 'essays' ? essaysView : pageTab === 'selfDoc' ? selfDocView : memoryView,
      selfConfirmDialog(),
      forgetPreview && !selfConfirm && dialog(t('memoryForgetPreview'), [
        h('p', { key: 'count', className: 'bff-mono' }, `${t('memoryAffected')}: ${forgetPreview.expandedIds.length} · ${t('memorySources')}: ${forgetPreview.sourceObservationIds.length}${Array.isArray(forgetPreview.digestIds) && forgetPreview.digestIds.length ? ` · ${t('memoryPanel.digestsRemoved')}: ${forgetPreview.digestIds.length}` : ''}`),
        forgetGroups(forgetPreview),
        Array.isArray(forgetPreview.diaryIds) && forgetPreview.diaryIds.length ? h('p', { key: 'diaries', className: 'bff-mono' }, `${t('diaryPanel.forgetDiaries')}: ${forgetPreview.diaryIds.length} · ${t('diaryPanel.forgetMixed')}: ${Array.isArray(forgetPreview.mixedDiaryIds) ? forgetPreview.mixedDiaryIds.length : 0}`) : null,
        // Diaries that stay but may still speak of it: the owner decides one by one (a new preview with that diary added).
        Array.isArray(forgetPreview.mentionDiaryIds) && forgetPreview.mentionDiaryIds.length ? h('div', { key: 'mentions' }, h('p', { className: 'bff-muted' }, t('diaryPanel.forgetMentions')),
          ...forgetPreview.mentionDiaryIds.map(id => h('div', { key: id, className: 'bff-actions' }, h('span', { className: 'bff-small', style: { whiteSpace: 'pre-wrap' } }, diaryLine(id)),
            button('diaryPanel.forgetToo', () => run(async () => { setForgetPreview(await request('/memory/forget-preview', { entityId: forgetPreview.entityId, ids: [...forgetPreview.ids, id] })); }), { className: 'bff-danger-ghost bff-sm', icon: 'trash' })))) : null,
        // What goes of her own along with it: her items and versions of her self document made from it, and the moods,
        // notes and reasons of the wake-ups whose briefing showed it (an older Authority sends none of these fields).
        (forgetPreview.selfItemIds?.length || forgetPreview.selfDocIds?.length) ? h('p', { key: 'self', className: 'bff-mono' }, `${t('selfPanel.forgetItems')}: ${forgetPreview.selfItemIds?.length ?? 0} · ${t('selfPanel.forgetDocs')}: ${forgetPreview.selfDocIds?.length ?? 0}`) : null,
        forgetPreview.selfDocCleared === true ? h('div', { key: 'selfdoc' }, alert('warn', t('selfPanel.forgetDocCleared'))) : null,
        forgetPreview.initiative?.wakeIds?.length ? h('p', { key: 'initiative', className: 'bff-mono' }, `${t('selfPanel.forgetWakes')}: ${forgetPreview.initiative.wakeIds.length} · ${t('selfPanel.forgetMoods')}: ${forgetPreview.initiative.moodIds?.length ?? 0} · ${t('selfPanel.forgetNotes')}: ${forgetPreview.initiative.noteIds?.length ?? 0} · ${t('selfPanel.forgetReasons')}: ${forgetPreview.initiative.reasons ?? 0} · ${t('selfPanel.forgetRequests')}: ${forgetPreview.initiative.requestIds?.length ?? 0}`) : null,
        // Her moods and notes that stay but may still speak of it: the owner removes them one by one (not a forget).
        Array.isArray(forgetPreview.mentionInitiative) && forgetPreview.mentionInitiative.length ? h('div', { key: 'records' }, h('p', { className: 'bff-muted' }, t('selfPanel.forgetMentions')),
          ...forgetPreview.mentionInitiative.map(record => { const words = typeof record.text === 'string' ? record.text : (record.kind === 'mood' ? wake?.moods : wake?.notes)?.find(item => item.id === record.id)?.text ?? '';
            return h('div', { key: `${record.kind}:${record.id}`, className: 'bff-actions' }, h('span', { className: 'bff-small', style: { whiteSpace: 'pre-wrap' } }, `${t(record.kind === 'mood' ? 'selfPanel.mood' : 'selfPanel.note')}: ${words.slice(0, 80) || '—'}`),
              button('diaryPanel.forgetToo', () => run(async () => { setForgetPreview(await request('/memory/forget-preview', { entityId: forgetPreview.entityId, ids: [...forgetPreview.ids, record.id] })); }), { className: 'bff-danger-ghost bff-sm', icon: 'trash' })); })) : null,
        h('p', { key: 'warning', className: 'bff-muted' }, t('memoryForgetWarning')), !data.world.paused && h('div', { key: 'pause' }, alert('warn', t('memoryPauseRequired')))], [
        button('discard', () => setForgetPreview(null), { className: 'bff-ghost', autoFocus: true, key: 'discard' }),
        button('memoryForgetConfirm', () => run(async () => {
          await request('/memory/forget', { entityId: forgetPreview.entityId, ids: forgetPreview.ids, expectedMemoryEpoch: forgetPreview.memoryEpoch, expectedRevision: forgetPreview.revision });
          setForgetPreview(null); await loadMemory(); await load(); setNotice(t('memoryCleanupPending'));
        }), { disabled: busy || !data.world.paused, className: 'bff-danger', icon: 'trash', key: 'confirm' })], () => setForgetPreview(null)),
      intentConfirm && dialog(t('memoryPanel.intentDeleteTitle'), [h('p', { key: 'intent' }, h('strong', null, String(intentConfirm.text ?? ''))), h('p', { key: 'warning', className: 'bff-muted' }, t('memoryPanel.intentDeleteWarning'))], [
        button('cardsPanel.cancel', () => setIntentConfirm(null), { className: 'bff-ghost', autoFocus: true, key: 'cancel' }),
        button('memoryPanel.intentDeleteConfirm', () => run(async () => {
          await request('/memory/intent/delete', { entityId: memory.entityId, id: intentConfirm.id });
          setIntentConfirm(null); await loadMemory(); setNotice(t('saved'));
        }), { className: 'bff-danger', icon: 'trash', key: 'confirm' })], () => setIntentConfirm(null)));
  }
  // The forget preview, item by item (an older Authority sends no `groups`: nothing here). Per category its total, then
  // its rows: date, the first words, and why it is caught (selected, or through which item); the first FORGET_FIRST
  // rows, and FORGET_MORE more on each "show more".
  function forgetGroups(preview) {
    if (!Array.isArray(preview?.groups) || !preview.groups.length) return null;
    const whyOf = row => row.why?.direct ? t('forgetItems.direct') : row.why?.via ? `${t('forgetItems.via')} ${t(`forgetItems.category.${row.why.via.category}`)}「${row.why.via.head || '—'}」` : t('forgetItems.viaUnknown');
    return h('div', { key: 'groups', className: 'bff-stack-sm bff-forget-items', style: { maxHeight: '50vh', overflowY: 'auto' } },
      h('p', { className: 'bff-muted' }, t('forgetItems.hint')),
      ...preview.groups.map(group => {
        const shown = forgetShown[group.category] ?? FORGET_FIRST, rows = group.items.slice(0, shown);
        return h('div', { key: group.category, className: 'bff-stack-sm' },
          h('h4', null, `${t(`forgetItems.category.${group.category}`)} · ${group.total}`, h('span', { className: 'bff-muted bff-small' }, ` ${t(`forgetItems.action.${group.category}`)}`)),
          h('ul', { className: 'bff-list' }, ...rows.map(row => h('li', { key: row.id, className: 'bff-small' },
            h('span', { className: 'bff-mono' }, row.at ? time(row.at) : '—'), ' ', h('span', { style: { whiteSpace: 'pre-wrap' } }, row.head || '—'),
            group.category === 'portraitEdit' ? h('span', { className: 'bff-muted' }, ` ${t('forgetItems.sentences').replace('{removed}', String(row.removed ?? 0)).replace('{left}', String(row.left ?? 0))}`) : null,
            // A memory that stays with fewer sources (or comes back with them): how many are forgotten, how many left.
            ['fewerSources', 'restored'].includes(group.category) && row.dropped !== undefined ? h('span', { className: 'bff-muted' }, ` ${t('forgetItems.sources').replace('{dropped}', String(row.dropped ?? 0)).replace('{left}', String(row.left ?? 0))}`) : null,
            h('span', { className: 'bff-muted' }, ` — ${whyOf(row)}`)))),
          group.items.length > shown ? button('forgetItems.more', () => setForgetShown({ ...forgetShown, [group.category]: shown + FORGET_MORE }), { className: 'bff-ghost bff-sm', key: 'more' }) : null,
          group.total > group.items.length && group.items.length <= shown ? h('p', { className: 'bff-muted bff-small' }, t('forgetItems.capped').replace('{shown}', String(group.items.length)).replace('{total}', String(group.total))) : null);
      }));
  }
  // "她写的东西": everything she wrote herself, newest first, with the anomaly marks; filters, paging, full text on
  // request, and export of the whole filtered list as a file made in this page (nothing is sent anywhere).
  function writtenPage() {
    const draft = writtenDraft, set = patch => setWrittenDraft({ ...draft, ...patch });
    const query = () => run(() => loadWritten(draft, 0));
    // Another page of the list as last queried (not of filters typed since).
    const page = offset => run(() => loadWritten(written?.draft ?? draft, offset));
    const ruleName = name => t(`written.rule.${name}`);
    // Every page of the list as queried, then one file. Read only; capped at 100 pages.
    const exportAs = format => run(async () => {
      const filters = written?.filters ?? writtenFilters(draft), items = [];
      for (let offset = 0, more = true, pages = 0; more && pages < 100; pages++) {
        const value = await request('/self/written', undefined, token, { ...filters, offset, limit: 100 });
        if (!validWritten(value)) throw Object.assign(new Error('invalid_response'), { code: 'invalid_response' });
        items.push(...value.items); more = value.more; offset += value.items.length;
      }
      const body = writtenExport(items, format, t, filters), blob = new Blob([body], { type: format === 'json' ? 'application/json' : 'text/markdown' });
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = `her-writing-${new Date().toISOString().slice(0, 10)}.${format === 'json' ? 'json' : 'md'}`;
      document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(t('written.exported').replace('{n}', String(items.length)));
    });
    const filters = h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('written.filters'))),
      text('written.hint'),
      h('div', { className: 'bff-actions', role: 'group', 'aria-label': t('written.types') }, ...WRITTEN_TYPES.map(type => h('label', { key: type, className: 'bff-check' },
        h('input', { type: 'checkbox', name: `written-${type}`, checked: draft.types.includes(type), disabled: busy, onChange: event => set({ types: event.target.checked ? [...draft.types, type] : draft.types.filter(item => item !== type) }) }),
        h('span', null, t(`written.type.${type}`))))),
      h('div', { className: 'bff-form-grid' },
        h('label', null, h('span', null, t('written.from')), h('input', { type: 'date', name: 'writtenFrom', value: draft.from, disabled: busy, onChange: event => set({ from: event.target.value }) })),
        h('label', null, h('span', null, t('written.to')), h('input', { type: 'date', name: 'writtenTo', value: draft.to, disabled: busy, onChange: event => set({ to: event.target.value }) })),
        h('label', null, h('span', null, t('written.q')), h('input', { name: 'writtenQ', value: draft.q, maxLength: 100, disabled: busy, onChange: event => set({ q: event.target.value }), onKeyDown: event => { if (event.key === 'Enter') query(); } })),
        h('label', null, h('span', null, t('written.person')), h('select', { name: 'writtenPerson', value: draft.person, disabled: busy, onChange: event => set({ person: event.target.value }) },
          h('option', { value: '' }, t('written.everyone')),
          ...(written?.people ?? []).map(row => h('option', { key: row.label, value: row.label }, row.owner ? `${t('peoplePanel.owner')} (${row.label})` : row.label))))),
      h('label', { className: 'bff-check' }, h('input', { type: 'checkbox', name: 'writtenFlagged', checked: draft.flagged, disabled: busy, onChange: event => set({ flagged: event.target.checked }) }), h('span', null, t('written.flaggedOnly'))),
      h('div', { className: 'bff-actions' },
        button('written.query', query, { icon: 'search' }),
        button('written.reset', () => { setWrittenDraft(WRITTEN_DRAFT); void run(() => loadWritten(WRITTEN_DRAFT, 0)); }, { className: 'bff-ghost' }),
        button('written.exportJson', () => exportAs('json'), { className: 'bff-ghost', icon: 'download', disabled: busy || !written?.total }),
        button('written.exportMarkdown', () => exportAs('md'), { className: 'bff-ghost', icon: 'download', disabled: busy || !written?.total })));
    const rules = written && h('details', { className: 'bff-card bff-guide' }, h('summary', null, icon('info'), t('written.rulesTitle')),
      h('dl', { className: 'bff-guide-list' }, ...written.rules.flatMap(rule => [h('dt', { key: `t:${rule.name}` }, `${ruleName(rule.name)} · ${t(`written.group.${rule.group}`)}`), h('dd', { key: `d:${rule.name}` }, t(`written.ruleHint.${rule.name}`))])));
    const entryRow = item => {
      const key = `${item.type}:${item.id}`, open = writtenOpen[key] === true, chars = [...item.text], cut = chars.length > 120;
      return h('li', { key, className: 'bff-card bff-stack-sm' },
        h('div', { className: 'bff-row' }, badge(t(`written.type.${item.type}`), 'primary'), item.meta?.kind ? badge(String(item.meta.kind)) : null,
          h('span', { className: 'bff-mono bff-small' }, item.at === null ? '—' : time(item.at)),
          item.personIsOwner ? badge(t('peoplePanel.owner'), 'primary', icon('star')) : item.person ? h('code', null, item.person) : null,
          ...item.people.map(label => h('code', { key: label }, label)),
          ...item.flags.map(flag => badge(`${ruleName(flag.rule)}：${flag.match}`, 'warn', icon('alert')))),
        h('p', { style: { whiteSpace: 'pre-wrap' } }, item.text ? open || !cut ? item.text : chars.slice(0, 120).join('') + '…' : t('written.empty')),
        open ? h('p', { className: 'bff-small bff-muted' }, `ID: ${item.id}`, item.sources.length ? ` · ${t('written.sources')}: ${item.sources.join(', ')}` : '') : null,
        cut || item.sources.length ? button(open ? 'written.collapse' : 'written.expand', () => setWrittenOpen({ ...writtenOpen, [key]: !open }), { className: 'bff-ghost bff-sm' }) : null);
    };
    const list = written && h('section', { className: 'bff-card' }, cardHead(h('h2', null, t('written.results'))),
      h('p', { className: 'bff-mono' }, `${t('written.total')}: ${written.total} · ${t('written.flaggedTotal')}: ${written.flaggedTotal}`),
      written.items.length ? h('ul', { className: 'bff-stack-sm bff-list' }, ...written.items.map(entryRow)) : text('written.none'),
      h('div', { className: 'bff-actions' },
        button('written.previous', () => page(Math.max(0, written.offset - WRITTEN_PAGE)), { className: 'bff-ghost bff-sm', disabled: busy || written.offset === 0 }),
        h('span', { className: 'bff-mono bff-small' }, written.total ? `${written.offset + 1}–${written.offset + written.items.length} / ${written.total}` : '0'),
        button('written.next', () => page(written.offset + WRITTEN_PAGE), { className: 'bff-ghost bff-sm', disabled: busy || !written.more })));
    return h('div', { className: 'bff-stack' }, filters, rules, list);
  }
  function speechSettings() {
    const paused = data.world.paused, voices = runtimeInfo?.voices, unavailable = runtimeInfo && runtimeInfo.speech.status !== 'ready';
    const removeConfirmation = id => dialog(t('speechPanel.remove'), [h('p', { key: 'warning', className: 'bff-muted' }, t('speechPanel.removeWarning')), !paused && h('div', { key: 'pause' }, alert('warn', t('speechPanel.pauseRequired')))], [
      button('discard', () => setConfirmRemove(false), { className: 'bff-ghost', autoFocus: true, key: 'discard' }),
      button('speechPanel.removeConfirm', () => run(async () => { await request('/voice/reference/remove', { expectedRevision: runtimeInfo.speech.configurationRevision, ...(id === true ? {} : { voiceId: id }), confirmed: true }); clearAudio(); setConfirmRemove(false); await loadRuntime(); setNotice(t('speechPanel.removeSubmitted')); }), { disabled: busy || !paused, className: 'bff-danger', icon: 'trash', key: 'confirm' })], () => setConfirmRemove(false));
    const audition = id => run(async () => {
      const current = generation.current, value = await request('/voice/test', { voiceId: id });
      if (!mounted.current || generation.current !== current) return;
      const blob = voiceTestBlob(value); clearAudio(); const url = URL.createObjectURL(blob); audioObjectURL.current = url;
      setAudioTest({ url, model: value.model, durationMs: value.durationMs }); setNotice(t('speechPanel.testReady'));
    });
    const ttsReady = engine => runtimeInfo.speech.models['tts:' + engine]?.componentsPresent && runtimeInfo.speech.models['tts:' + engine]?.enabled;
    const tts = ttsBackend(runtimeInfo?.speech);
    return h(React.Fragment, null,
      h('section', { className: 'bff-card' }, cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('mic')), h('h2', null, t('speechPanel.title'))),
        button('speechPanel.refresh', () => run(loadRuntime), { className: 'bff-ghost bff-sm', icon: 'refresh' })),
        text('speechPanel.localHint'), !runtimeInfo ? text('speechPanel.pending') : unavailable ? alert('warn', t('speechPanel.unavailable.' + runtimeInfo.speech.status), { role: 'alert' }) : h(React.Fragment, null,
          h('div', { className: 'bff-table' }, h('table', null,
            h('thead', null, h('tr', null, ...['role', 'model', 'components', 'admission'].map(key => h('th', { key, scope: 'col' }, t('speechPanel.' + key))))),
            h('tbody', null, ...Object.entries(runtimeInfo.speech.models).map(([key, model]) => h('tr', { key },
              h('td', null, key.startsWith('tts:') ? t('speechPanel.tts') : t('speechPanel.' + key)), h('td', { className: 'bff-mono' }, model.model),
              h('td', null, badge(t(model.componentsPresent ? 'speechPanel.present' : 'speechPanel.missing'), model.componentsPresent ? 'ok' : 'danger')),
              h('td', null, badge(t(!model.enabled ? 'disabled' : model.verified ? 'speechPanel.benchmarkPassed' : 'speechPanel.notVerified'), !model.enabled ? '' : model.verified ? 'ok' : 'warn'))))))),
          // Plain wrapping text (long sentences); only the short backend name is a badge.
          tts && h('p', { className: 'bff-muted' }, t('speechPanel.ttsBackend'), ' ', badge(tts.backend === 'vulkan' ? 'Vulkan' : 'CPU', !tts.observed ? '' : tts.fallback ? 'warn' : 'ok'), ' ',
            [t('speechPanel.ttsDevice.' + tts.device), t((tts.observed ? 'speechPanel.ttsLast.' : 'speechPanel.ttsExpected.') + tts.backend), ...(tts.fallback ? [t('speechPanel.ttsFallback.' + tts.fallback)] : [])].join(' · ')),
          text('speechPanel.benchmarkHint'),
          h('form', { onSubmit: event => { event.preventDefault(); if (!paused) return; void run(async () => {
            await request('/speech', speechPayload(runtimeInfo.speech.configurationRevision, speechDraft)); await loadRuntime(); setNotice(t('saved'));
          }); } },
            h('div', { className: 'bff-form-grid' },
              ...[['numThreads', 1, 16], ['maxTextChars', 1, 120]].map(([key, min, max]) => h('label', { key }, h('span', null, t('speechPanel.' + key)), h('input', { type: 'number', min, max, step: 1, required: true, value: speechDraft[key], disabled: busy || !paused, onChange: e => setSpeechDraft({ ...speechDraft, [key]: e.target.value }) })))),
            !paused && alert('warn', t('speechPanel.pauseRequired')),
            h('button', { type: 'submit', disabled: busy || !paused }, icon('save'), t('speechPanel.save'))))),
      runtimeInfo && !unavailable && h('section', { className: 'bff-card' }, cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('volume')), h('h2', null, t('speechPanel.voiceTitle')))),
        text('speechPanel.voiceHint'), text('speechPanel.conditioningHint'),
        !voices.profiles.length ? h('div', { role: 'status', className: 'bff-empty' }, icon('volume'), h('p', null, t('speechPanel.noVoices'))) : h('div', { className: 'bff-table' }, h('table', null,
          h('thead', null, h('tr', null, ...['voiceLabel', 'voiceLanguage', 'voiceScope', 'voiceReference', 'voiceActions'].map(key => h('th', { key, scope: 'col' }, t('speechPanel.' + key))))),
          h('tbody', null, ...voices.profiles.map(p => h('tr', { key: p.id },
            h('td', null, h('div', { className: 'bff-actions' }, h('strong', null, p.label), h('code', { className: 'bff-subtle' }, p.id), voices.defaultVoice === p.id ? badge(t('speechPanel.isDefault'), 'primary', icon('star')) : null)),
            h('td', { className: 'bff-mono' }, p.referenceLanguage), h('td', null, badge(t('speechPanel.scope.' + p.usageScope))),
            h('td', null, badge(t(p.hasReference ? 'speechPanel.referenceOk' : 'speechPanel.referenceMissing'), p.hasReference ? 'ok' : 'danger')),
            h('td', null, h('div', { className: 'bff-actions' },
              voices.defaultVoice !== p.id && button('speechPanel.makeDefault', () => run(async () => { await request('/voice/default', { expectedRevision: runtimeInfo.speech.configurationRevision, voiceId: p.id }); await loadRuntime(); setNotice(t('saved')); }), { disabled: busy || !paused, className: 'bff-ghost bff-sm', icon: 'star' }),
              button('speechPanel.test', () => audition(p.id), { disabled: busy || !paused || !p.hasReference || !ttsReady(p.engine), className: 'bff-ghost bff-sm', icon: 'volume' }),
              button('speechPanel.remove', () => setConfirmRemove(p.id), { disabled: busy || !paused || voices.cleanupPending, className: 'bff-danger-ghost bff-sm', icon: 'trash' })))))))),
        voices.defaultVoice === null && voices.profiles.length > 0 && alert('info', t('speechPanel.noDefault')),
        voices.cleanupPending && h(React.Fragment, null, alert('warn', t('speechPanel.cleanupPending')),
          h('div', { className: 'bff-actions' }, button('speechPanel.retryCleanup', () => setConfirmRemove(true), { disabled: busy || !paused, icon: 'refresh' }))),
        audioTest && h('div', { className: 'bff-audio' }, h('p', { className: 'bff-small bff-muted' }, `${audioTest.model} · ${(audioTest.durationMs / 1000).toFixed(1)} ${t('speechPanel.seconds')}`), h('audio', { controls: true, preload: 'none', src: audioTest.url, 'aria-label': t('speechPanel.testAudio') })),
        text('speechPanel.testHint'),
        !voices.cleanupPending && h(React.Fragment, null, h('hr'), h('h3', null, t('speechPanel.addVoice')), h('form', { onSubmit: event => {
          event.preventDefault(); if (!paused) return; void run(async () => {
            const file = referenceFileInput.current?.files?.[0], transcript = referenceTranscriptInput.current?.value || '', authorized = referenceConsentInput.current?.checked === true;
            try {
              if (!authorized) throw Object.assign(new Error('reference_authorization_required'), { code: 'reference_authorization_required' });
              const audioBase64 = await readReferenceFile(file), payload = referencePayload(runtimeInfo.speech.configurationRevision, audioBase64, transcript, authorized, voiceDraft);
              clearReferenceInputs(); await request('/voice/reference', payload); clearAudio(); setVoiceDraft(VOICE_DRAFT); await loadRuntime(); setNotice(t('speechPanel.referenceSaved'));
            } finally { clearReferenceInputs(); }
          });
        } },
          h('div', { className: 'bff-form-grid' },
            ...[['voiceId', 40], ['label', 64], ['language', 3]].map(([key, maxLength]) => h('label', { key }, h('span', null, t('speechPanel.voiceField.' + key)), h('input', { value: voiceDraft[key], required: true, maxLength, disabled: busy || !paused, autoComplete: 'off', spellCheck: false, onChange: e => setVoiceDraft({ ...voiceDraft, [key]: e.target.value }) }))),
            h('label', null, h('span', null, t('speechPanel.voiceField.usageScope')), h('select', { value: voiceDraft.usageScope, disabled: busy || !paused, onChange: e => setVoiceDraft({ ...voiceDraft, usageScope: e.target.value }) }, ...['private', 'public'].map(scope => h('option', { key: scope, value: scope }, t('speechPanel.scope.' + scope)))))),
          h('label', null, h('span', null, t('speechPanel.audioFile')), h('input', { ref: referenceFileInput, type: 'file', accept: '.wav,audio/wav', required: true, disabled: busy || !paused })),
          h('label', null, h('span', null, t('speechPanel.transcript')), h('textarea', { ref: referenceTranscriptInput, required: true, maxLength: 1000, disabled: busy || !paused, autoComplete: 'off', spellCheck: false })),
          h('label', { className: 'bff-check' }, h('input', { ref: referenceConsentInput, type: 'checkbox', required: true, disabled: busy || !paused }), h('span', null, t('speechPanel.authorized'))),
          !paused && alert('warn', t('speechPanel.pauseRequired')),
          h('button', { type: 'submit', disabled: busy || !paused }, icon('upload'), t('speechPanel.upload')))),
        confirmRemove !== false && removeConfirmation(confirmRemove)),
      videoCard(),
      h('section', { className: 'bff-card' }, cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('image')), h('h2', null, t('speechPanel.imageTitle')))), text(runtimeInfo ? 'speechPanel.imageUnavailable' : 'speechPanel.pending')));
  }
  // Watching videos: whether the capability is configured, the operator's cookies by their state and times only (the
  // content service never sends anything of the cookies themselves), and how the last request for what the accounts she
  // follows posted ended (her own videos; nothing while that is not configured).
  function videoCard() {
    const video = runtimeInfo?.video, head = cardHead(h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile' }, icon('video')), h('h2', null, t('videoPanel.title'))));
    if (!video) return h('section', { className: 'bff-card' }, head, text(runtimeInfo ? 'videoPanel.unavailable' : 'speechPanel.pending'));
    const named = (key, fallback) => { const label = t(key); return label === key ? fallback : label; };
    const { cookie, feed } = video, tone = { configured: 'ok', none: '', unsafe: 'danger', invalid: 'danger' }[cookie.state];
    return h('section', { className: 'bff-card' }, head, text('videoPanel.hint'),
      h('dl', { className: 'bff-kv' }, ...[
        ['capability', badge(t(video.configured ? 'videoPanel.configured' : 'videoPanel.notConfigured'), video.configured ? 'ok' : 'warn')],
        ['cookie', h('span', { className: 'bff-row' }, badge(t(`videoPanel.cookieState.${cookie.state}`), tone), cookie.state === 'configured' && cookie.suspectedExpired ? badge(t('videoPanel.suspectedExpired'), 'warn') : null)],
        ['lastSuccess', cookie.lastSuccessAt ? time(cookie.lastSuccessAt) : '—'],
      ].map(([key, value]) => h('div', { key }, h('dt', null, t(`videoPanel.${key}`)), h('dd', null, value)))),
      text('videoPanel.cookieHint'), feed && h('p', null, `${t('videoPanel.feed.title')} `, badge(named(`videoPanel.feed.state.${feed.code}`, feed.code), { ok: 'ok', waiting: '' }[feed.code] ?? 'warn'),
        h('span', { className: 'bff-small bff-muted' }, [feed.triedAt && `${t('videoPanel.feed.tried')} ${time(feed.triedAt)}`, feed.gotAt && `${t('videoPanel.feed.got')} ${time(feed.gotAt)}`,
          ['ok', 'format'].includes(feed.code) && `${t('videoPanel.feed.total')} ${feed.total} · ${t('videoPanel.feed.skipped')} ${feed.skipped}`].filter(Boolean).map(part => ` · ${part}`).join(''))),
      feed && text('videoPanel.feed.hint'));
  }
  function runtime() {
    return h(React.Fragment, null,
      standalone ? h('section', { className: 'bff-card' }, h('h2', null, t('runtime')), text('standaloneRuntimeHint')) : h(React.Fragment, null, ...[['runtime', 'runtimeHint'], ['strategy', 'strategyHint']].map(([title, hint]) => h('section', { key: title, className: 'bff-card' }, h('h2', null, t(title)), text(hint)))),
      standalone && speechSettings(), modelSettings(), providerKeys(), thinkingCard(), stickersCard(),
      h('section', { className: 'bff-card' }, h('h2', null, t('setup')), text(standalone ? 'standaloneSetupHint' : 'setupHint')));
  }
  function skeleton() {
    const block = (height, width = '100%') => h('div', { className: 'bff-skeleton', style: { height, width } });
    return h('div', { className: 'bff-page' }, h('p', { className: 'bff-sr-only' }, t('loading')),
      h('div', { className: 'bff-stack-sm', 'aria-hidden': true }, block(22, 180), block(14, 'min(420px,80%)')),
      h('div', { className: 'bff-grid', 'aria-hidden': true }, block(84), block(84), block(84), block(84)),
      h('div', { 'aria-hidden': true }, block(160)), h('div', { 'aria-hidden': true }, block(120)));
  }
  // Command palette (cmd/ctrl-K): navigation plus the same actions the visible controls offer.
  const commands = !token || !data ? [] : [
    ...NAV.map(item => ({ id: 'go-' + item.id, group: 'shell.pages', label: t(`page.${item.id}`), icon: item.icon, keys: ['G', item.key], disabled: busy, run: () => go(item.id) })),
    { id: 'refresh', group: 'shell.actions', label: t('refresh'), icon: 'refresh', disabled: busy, run: refreshAll },
    { id: 'theme', group: 'shell.actions', label: t(effectiveTheme === 'dark' ? 'shell.themeLight' : 'shell.themeDark'), icon: effectiveTheme === 'dark' ? 'sun' : 'moon', run: toggleTheme },
    { id: 'system', group: 'shell.actions', label: t('shell.themeSystem'), icon: 'monitor', run: () => setTheme('system') },
    { id: 'logout', group: 'shell.actions', label: t('logout'), icon: 'logout', run: forget },
  ];
  const query = (palette?.query || '').trim().toLowerCase();
  const matches = commands.filter(command => !query || command.label.toLowerCase().includes(query) || command.id.includes(query));
  const selected = palette ? Math.min(palette.index, Math.max(0, matches.length - 1)) : 0;
  function execute(command) { if (!command || command.disabled) return; setPalette(null); command.run(); }
  function commandPalette() {
    let lastGroup = '';
    return h('div', { className: 'bff-overlay', onClick: event => { if (event.target === event.currentTarget) setPalette(null); } },
      h('div', { className: 'bff-palette', role: 'dialog', 'aria-modal': true, 'aria-label': t('shell.palette') },
        h('div', { className: 'bff-palette-in' }, icon('search'),
          h('input', { autoFocus: true, value: palette.query, placeholder: t('shell.paletteSearch'), 'aria-label': t('shell.paletteSearch'), role: 'combobox', 'aria-expanded': true, 'aria-controls': 'bff-palette-list', 'aria-activedescendant': matches[selected] ? 'bff-cmd-' + matches[selected].id : undefined, autoComplete: 'off', spellCheck: false,
            onChange: event => setPalette({ query: event.target.value, index: 0 }),
            onKeyDown: event => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); const step = event.key === 'ArrowDown' ? 1 : -1; setPalette({ ...palette, index: matches.length ? (selected + step + matches.length) % matches.length : 0 }); }
              else if (event.key === 'Enter') { event.preventDefault(); execute(matches[selected]); }
            } }), kbd('Esc')),
        h('div', { className: 'bff-palette-list', id: 'bff-palette-list', role: 'listbox' },
          matches.length ? matches.flatMap((command, index) => {
            const heading = command.group !== lastGroup ? h('div', { key: 'group-' + command.group, className: 'bff-side-section', role: 'presentation' }, t(command.group)) : null;
            lastGroup = command.group;
            return [heading, h('button', { key: command.id, id: 'bff-cmd-' + command.id, type: 'button', role: 'option', className: 'bff-palette-item', 'aria-selected': index === selected, disabled: command.disabled, tabIndex: -1,
              onMouseEnter: () => setPalette({ ...palette, index }), onClick: () => execute(command) }, icon(command.icon), command.label, command.keys ? h('span', { className: 'bff-row', style: { marginLeft: 'auto', gap: '2px' } }, ...command.keys.map(kbd)) : null)];
          }) : h('p', { className: 'bff-palette-empty' }, t('shell.paletteEmpty'))),
        h('div', { className: 'bff-palette-foot' }, h('span', null, kbd('↑'), ' ', kbd('↓'), ' ', t('shell.paletteSelect')), h('span', null, kbd('↵'), ' ', t('shell.paletteRun')), h('span', null, t('shell.paletteGo')))));
  }
  keyHandler.current = event => {
    if (!token || !data) return;
    const key = event.key || '';
    if ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k') { event.preventDefault(); setPalette(palette ? null : { query: '', index: 0 }); return; }
    if (key === 'Escape') {
      if (palette) setPalette(null);
      else if (selfConfirm && !busy) setSelfConfirm(null);
      else if (workspaceConfirm && !busy) setWorkspaceConfirm(false);
      else if (forgetPreview && !busy) setForgetPreview(null);
      else if (confirmRemove !== false && !busy) setConfirmRemove(false);
      else if (cardConfirm && !busy) setCardConfirm(null);
      else if (intentConfirm && !busy) setIntentConfirm(null);
      else if (timedConfirm && !busy) setTimedConfirm(null);
      else if (drawer) setDrawer(false);
      return;
    }
    const target = event.target || {};
    if (palette || forgetPreview || selfConfirm || workspaceConfirm || confirmRemove !== false || cardConfirm || intentConfirm || timedConfirm || event.metaKey || event.ctrlKey || event.altKey || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable) return;
    if (key.toLowerCase() === 'g') { gPressedAt.current = Date.now(); return; }
    if (Date.now() - gPressedAt.current < 1200) {
      gPressedAt.current = 0;
      const item = NAV.find(entry => entry.key === key.toUpperCase());
      if (item && !busy) { event.preventDefault(); go(item.id); }
    }
  };
  const noticeWarn = notice === t('modelTestFailed') || typeof notice === 'string' && notice.startsWith(t('memoryCleanupPending'));
  const toasts = h('div', { className: 'bff-toasts', 'aria-live': 'polite' }, notice ? h('div', { className: 'bff-toast', role: 'status', key: notice },
    h('span', { style: noticeWarn ? { color: 'var(--bff-warn)', display: 'flex' } : { display: 'flex' } }, icon(noticeWarn ? 'alert' : 'check')), h('p', null, notice),
    h('button', { type: 'button', className: 'bff-icon-btn', 'aria-label': t('shell.dismiss'), onClick: () => setNotice('') }, icon('x'))) : null);
  const busyLive = h('div', { role: 'status', 'aria-live': 'polite', className: 'bff-sr-only' }, busy ? t('busy') : '');
  const errorAlert = error ? alert('danger', error, { role: 'alert' }) : null;
  const themeButton = h('button', { type: 'button', className: 'bff-icon-btn', onClick: toggleTheme, 'aria-label': t(effectiveTheme === 'dark' ? 'shell.themeLight' : 'shell.themeDark'), title: t(effectiveTheme === 'dark' ? 'shell.themeLight' : 'shell.themeDark') }, icon(effectiveTheme === 'dark' ? 'sun' : 'moon'));
  if (!token) {
    return h('div', { className: 'bff-world bff-auth-wrap', 'aria-busy': busy },
      h('main', { className: 'bff-card bff-auth' },
        h('div', { className: 'bff-spread' }, h('div', { className: 'bff-row' }, h('span', { className: 'bff-tile bff-logo' }, h('img', { src: '/icon.svg', alt: '' })), h('h1', null, t('title'))), themeButton),
        text(standalone ? 'standaloneDescription' : 'description'), errorAlert,
        h('h2', null, t('authorization')), text('authHint'),
        h('form', { onSubmit: event => { event.preventDefault(); if (!input.trim() || busy) return; const credential = input.trim();
          try { sessionStorage.setItem(TOKEN_KEY, credential); } catch {} setToken(credential); setInput('');
        } }, h('label', null, h('span', null, t('token')), h('input', { type: 'password', value: input, onChange: event => setInput(event.target.value), autoComplete: 'off', spellCheck: false, disabled: busy })),
        h('button', { type: 'submit', disabled: busy || !input.trim() }, icon('lock'), t('login')))),
      busyLive, toasts);
  }
  const tabLoading = busy && ((tab === 'channels' && !qq) || (tab === 'people' && !people) || (tab === 'persona' && !cards) || (tab === 'quota' && !quota) || (standalone && tab === 'runtime' && !runtimeInfo));
  const current = NAV.find(item => item.id === tab) || NAV[0];
  return h('div', { className: `bff-world bff-app${drawer ? ' bff-drawer-open' : ''}`, 'aria-busy': busy },
    h('aside', { className: 'bff-side', 'aria-label': t('title') },
      h('div', { className: 'bff-brand' }, h('span', { className: 'bff-tile bff-logo' }, h('img', { src: '/icon.svg', alt: '' })),
        h('div', { className: 'bff-grow' }, h('div', { className: 'bff-brand-name' }, t('title')), h('div', { className: 'bff-brand-sub' }, t('shell.subtitle'))),
        h('button', { type: 'button', className: 'bff-icon-btn bff-mobile-only', 'aria-label': t('shell.closeMenu'), onClick: () => setDrawer(false) }, icon('x'))),
      data && h('button', { type: 'button', className: 'bff-search', onClick: () => setPalette({ query: '', index: 0 }) }, icon('search'), h('span', { className: 'bff-grow' }, t('shell.search')), kbd(MOD), kbd('K')),
      // The pages by area: each area a labelled group of its page buttons (Tab reaches every one).
      data && h('nav', { 'aria-label': t('title') }, ...AREAS.map(area => h('div', { key: area, className: 'bff-nav-group', role: 'group', 'aria-labelledby': `bff-area-${area}` },
        h('div', { className: 'bff-side-section', id: `bff-area-${area}` }, t(`areas.${area}`)),
        ...NAV.filter(item => item.area === area).map(item => h('button', { key: item.id, type: 'button', className: 'bff-nav', disabled: busy, 'aria-current': tab === item.id ? 'page' : undefined, onClick: () => go(item.id) },
          icon(item.icon), t(`page.${item.id}`),
          item.id === 'memory' && data.counts.pending > 0 ? h('span', { className: 'bff-nav-count' }, String(data.counts.pending)) : null,
          h('span', { className: 'bff-nav-hint', 'aria-hidden': true }, kbd('G'), kbd(item.key))))))),
      h('div', { className: 'bff-side-foot' },
        data && h('div', { className: 'bff-side-card' },
          h('div', { className: 'bff-row' }, h('span', { className: 'bff-small bff-muted' }, t('shell.worldStatus')), worldBadge()),
          h('div', { className: 'bff-row' }, h('span', { className: 'bff-small bff-muted' }, t('revision')), h('span', { className: 'bff-mono' }, String(data.world.revision)))),
        h('div', { className: 'bff-spread' }, h('span', { className: 'bff-op' }, icon('shield'), t('shell.authorized')), themeButton),
        button('logout', forget, { className: 'bff-ghost bff-sm', icon: 'logout' }))),
    h('div', { className: 'bff-scrim', onClick: () => setDrawer(false), 'aria-hidden': true }),
    h('div', { className: 'bff-main' },
      h('header', { className: 'bff-topbar' },
        h('button', { type: 'button', className: 'bff-icon-btn bff-mobile-only', 'aria-label': t('shell.menu'), 'aria-expanded': drawer, onClick: () => setDrawer(true) }, icon('menu')),
        h('div', { className: 'bff-crumb' }, h('span', { className: 'bff-muted bff-hide-sm' }, t(`areas.${current.area}`)), h('span', { className: 'bff-hide-sm' }, icon('chevron')), h('strong', null, t(`page.${current.id}`))),
        h('div', { className: 'bff-grow' }),
        data && h('span', { className: 'bff-hide-sm' }, worldBadge()),
        button('refresh', refreshAll, { className: 'bff-ghost bff-sm', icon: 'refresh' }),
        data && h('button', { type: 'button', className: 'bff-icon-btn', 'aria-label': `${t('shell.palette')} (${MOD}K)`, title: `${t('shell.palette')} ${MOD}K`, onClick: () => setPalette({ query: '', index: 0 }) }, icon('command')),
        busy && h('div', { className: 'bff-busybar', 'aria-hidden': true })),
      h('main', { className: 'bff-content' }, errorAlert,
        !data ? (busy ? skeleton() : h('div', { className: 'bff-empty' }, icon('alert'), h('p', null, t('error'))))
          : tabLoading ? skeleton()
          : h('section', { className: 'bff-page', key: tab, 'aria-labelledby': 'bff-page-title' },
            h('div', { className: 'bff-page-head' }, h('div', null, h('h1', { id: 'bff-page-title' }, t(`page.${current.id}`)), tab === 'overview' && h('p', null, t(standalone ? 'standaloneDescription' : 'description')))),
            tab === 'overview' ? overview() : tab === 'quota' ? quotaPage() : tab === 'background' ? background() : tab === 'persona' ? persona() : tab === 'people' ? peoplePage() : tab === 'memory' ? memories() : tab === 'written' ? writtenPage() : tab === 'initiative' ? initiative() : tab === 'channels' ? channels() : runtime()))),
    palette && commandPalette(), busyLive, toasts);
}
export function flattenDictionary(dictionary, prefix = '') {
  return Object.fromEntries(Object.entries(dictionary).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    return typeof value === 'string' ? [[path, value]] : Object.entries(flattenDictionary(value, path));
  }));
}
