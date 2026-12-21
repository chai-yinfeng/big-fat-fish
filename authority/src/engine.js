import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Store, DEFAULT_ENTITY_ID } from './store.js';
import { SELF_PERSON, GROUP_PREFIX, capability, canonical, closed, contextScope, enumeration, fail, groupFlag, groupKey, groupScope, identifier, integer, jsonValue, resolveIdentity, text } from './identity.js';
import { POLICIES, validatePayload, review } from './policies.js';
import { normalizePersona, validatePersonaPatch } from './persona.js';
import { tokenize } from './util.js';
import { renderContextParts, renderProfile, renderPortrait, renderContinuation, renderSelfDoc, PROFILE_CHARS, CONTINUATION_CHARS, RETRIEVED_ITEMS, RECENT_LINES, RECENT_CHARS, DEFAULT_CONTEXT_CHARS, personaBudget, personaContextText, opaquePerson, opaqueStream, opaqueMember } from './context.js';
import { BACKGROUND_PROPOSAL, keptAliases, validAliases } from './consolidation.js';
import { INTENT, parseAt } from './intents.js';
import { CARDS_KEY, CARD_SUMMARY_CHARS, CARD_TAGS, CARD_TAG_CHARS, CARD_TITLE_CHARS, DEFAULT_CARD_ID, MAX_PERSONA_CARDS, SELF_NOTE_KINDS, initialLibrary } from './cards.js';
import { INBOX_KEY } from './persona-inbox.js';
import { ZEST, ZEST_KEY, ZEST_KINDS, renderZest } from './zest.js';
import { PortraitDomain } from './portrait.js';
import { beijingDay } from './wake.js';
import { channel } from '../../capabilities/channels/index.js';
import { TurnLeases } from './turns.js';
import { LIMIT_KINDS, spendByPerson, spendView } from './limits.js';
import { CEILINGS, ceilingLine, ceilingsView, recordCeiling } from './ceilings.js';
import { forgetInMerges, mergePeople, mergePreview, mergeRecords, undoMerge } from './person-merge.js';
export {
  DEFAULT_ENTITY_ID
}
from './store.js';
export const MAX_ADMITTED_PEOPLE = 40;
const validZestMessages=value=>Number.isInteger(value)&&value>=ZEST.minMessages&&value<=ZEST.maxMessages;
/** Size of the in-memory injection trace (newest context() calls; gone on restart). */
export const TRACE_LIMIT = 400;
/** Most memory IDs one context() call may exclude. */
export const MAX_CONTEXT_EXCLUDE = 256;
/** Metadata key of the secret the per-person spend tags are made with (no schema change; never leaves Authority). */
export const SPEND_TAG_KEY = 'spend.tagKey';
/** Metadata key of the world's conversation settings (no schema change). */
export const CONVERSATION_SETTINGS_KEY = 'conversation.settings';
/** Metadata key of each conversation's replay window start, as its executor last reported it (no schema change). */
export const WINDOWS_KEY = 'context.windows';
const OWNER = 'person:owner';
/** Metadata key of the settings of group chat (no schema change): `{ callNames: [...] }`. */
export const GROUP_SETTINGS_KEY = 'groups.settings';
/** Group chat bounds: other names she answers to in a group (count and length), accounts in one member report, and
 * the length of a member's name as it is kept. */
export const GROUP = Object.freeze({ callNames: 8, callNameMin: 2, callNameMax: 12, syncMembers: 200, nameChars: 12 });
/** A member's group card as it is kept and shown: untrusted text, so no control characters and no brackets of any
 * kind (it cannot open a line head or a label of its own), short, and never an account-like run of digits. */
export function memberName(value){
  const cleaned=[...String(typeof value==='string'?value:'').normalize('NFKC').replace(/[\p{Cc}\u2028\u2029]/gu,' ').replace(/[\p{Cf}\[\]［］【】〔〕〖〗「」『』《》〈〉<>＜＞(){}（）｛｝]/gu,'').replace(/\s+/g,' ').trim()].slice(0,GROUP.nameChars).join('').trim();
  return /\d{7,}/.test(cleaned)?'（群友）':cleaned;
}
/** An actor or conversation ID as a channel names it: inside the channel's own namespace, plain and bounded. */
function channelId(capabilityId,value){
  if(typeof value!=='string'||value.length>128||!value.startsWith(capabilityId+':')||!/^[A-Za-z0-9:._-]+$/.test(value))fail('VALIDATION_ERROR','Invalid channel identifier');
  return value;
}
export class Authority extends PortraitDomain {
  constructor(options){
    super();
    closed(options,['file','clock','persona','initialPaused','migrations','contentService','random','log'],['file']);
    text(options.file,4096);
    if(options.initialPaused!==undefined&&typeof options.initialPaused!=='boolean')fail('VALIDATION_ERROR','initialPaused must be boolean');
    if(options.clock!==undefined&&typeof options.clock!=='function')fail('VALIDATION_ERROR','clock must be function');
    this.clock=options.clock??Date.now;
    // The random source of her wake-up schedule and of the pick of a person (wake.js); tests give their own.
    if(options.random!==undefined&&typeof options.random!=='function')fail('VALIDATION_ERROR','random must be function');
    this.random=options.random??Math.random;
    // Where a reached ceiling's one line goes (ceilings.js); tests give their own.
    if(options.log!==undefined&&typeof options.log!=='function')fail('VALIDATION_ERROR','log must be function');
    this.log=options.log??(line=>process.stderr.write(line+'\n'));
    jsonValue(options.persona??{});
    const persona=validated(()=>normalizePersona(options.persona??{})),
    at=this.now();
    this.store=new Store(options.file,{
      world:{
        paused:options.initialPaused??false,revision:1,anchorWorldAt:at,anchorRealAt:at
      },persona,personaRevision:1,facts:[],experiences:[],notes:[],appraisals:[],relationships:{}
    },options.migrations?{
      migrations:options.migrations
    }:{});
    // Whether this deployment has a content service: it is then a party of every cleanup job (memory.js cleanupParties).
    this.contentService=options.contentService===true;
    this.processing=false;
    this.traces=[];
    this.traceSeq=0;
    // Where each conversation's replay window starts, as its executor last reported it (`windowFromAt` of
    // context()); kept in the metadata key WINDOWS_KEY as well, so that a restart still knows it.
    this.windows=null;
    // One turn of a person at a time across channels (turns.js). In memory only: a restart forgets every lease.
    this.turnLeases=new TurnLeases(()=>this.now());
  }
  now(){
    return integer(this.clock());
  }
  /** The replay windows (above), read from WINDOWS_KEY on first use. */
  get windows(){
    if(!this.windowsMap){
      let stored={};
      try{ stored=JSON.parse(this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(WINDOWS_KEY)?.value??'{}'); }catch{}
      this.windowsMap=new Map(Object.entries(stored&&typeof stored==='object'?stored:{}).filter(([,at])=>Number.isSafeInteger(at)));
    }
    return this.windowsMap;
  }
  set windows(value){ this.windowsMap=value; }
  worldStatus(){
    const w=this.store.get('state').world,
    realNow=this.now();
    return{
      paused:w.paused,
      revision:w.revision,
      worldNow:w.anchorWorldAt+(w.paused?0:realNow-w.anchorRealAt),
      realNow
    };
  }
  setWorldPaused(input){
    closed(input,['paused','expectedRevision'],['paused']);
    if(input.expectedRevision!==undefined)integer(input.expectedRevision,1);
    if(typeof input.paused!=='boolean')fail('VALIDATION_ERROR','paused must be boolean');
    return this.store.transaction(()=>{
      if(input.paused===false&&this.store.db.prepare("SELECT 1 FROM cleanup_jobs WHERE status='pending' LIMIT 1").get())fail('CONFLICT','Complete controlled cleanup before resuming',409);
      const state=this.store.get('state');
      if(input.expectedRevision!==undefined&&state.world.revision!==input.expectedRevision)fail('CONFLICT','World revision conflicts',409);
      const status=this.worldStatus();
      if(status.paused===input.paused)return status;
      state.world={
        paused:input.paused,revision:status.revision+1,anchorWorldAt:status.worldNow,anchorRealAt:status.realNow
      };
      this.store.set('state',state);
      this.store.audit({
        type:'world.pause',paused:input.paused,worldRevision:state.world.revision,revision:this.store.nextRevision(),at:status.realNow
      });
      return{
        ...status,paused:input.paused,revision:state.world.revision
      };
    });
  }
  registerCapability(input){
    closed(input,['id','policy']);
    identifier(input.id);
    enumeration(input.policy,POLICIES);
    return this.store.transaction(()=>{
      const old=this.store.db.prepare('SELECT * FROM capabilities WHERE id=?').get(input.id);
      if(old){
        if(old.policy!==input.policy)fail('CONFLICT','Capability conflicts',409);
        return{
          ...input
        };
      }
      this.store.db.prepare('INSERT INTO capabilities(id,policy) VALUES(?,?)').run(input.id,input.policy);
      this.adminAudit('capability.register',input);
      return{
        ...input
      };
    });
  }
  bindActor(input){
    closed(input,['capabilityId','externalActorId','personId']);
    identifier(input.externalActorId);
    identifier(input.personId);
    // Her own conversation's person is nobody: no account is ever bound to it. Nor to a group's scope key.
    if(input.personId===SELF_PERSON||input.personId.startsWith(GROUP_PREFIX))fail('VALIDATION_ERROR','Reserved person');
    return this.store.transaction(()=>{
      capability(this.store,input.capabilityId);
      const old=this.store.db.prepare('SELECT person_id FROM actors WHERE capability_id=? AND actor_id=?').get(input.capabilityId,input.externalActorId);
      if(old){
        if(old.person_id!==input.personId)fail('CONFLICT','Actor binding conflicts',409);
        return{
          ...input
        };
      }
      this.store.db.prepare('INSERT INTO actors(capability_id,actor_id,person_id) VALUES(?,?,?)').run(input.capabilityId,input.externalActorId,input.personId);
      this.adminAudit('actor.bind',input);
      return{
        ...input
      };
    });
  }
  bindStream(input){
    closed(input,['capabilityId','streamId','personId','audience','entityId'],['capabilityId','streamId','personId','audience']);
    identifier(input.streamId);
    identifier(input.personId);
    // A group's scope key is bound by enableGroup only.
    if(input.personId===SELF_PERSON||input.personId.startsWith(GROUP_PREFIX))fail('VALIDATION_ERROR','Reserved person');
    enumeration(input.audience,['private','shared']);
    const entityId=input.entityId??DEFAULT_ENTITY_ID;
    this.entity(entityId);
    return this.store.transaction(()=>{
      capability(this.store,input.capabilityId);
      const old=this.store.db.prepare('SELECT * FROM streams WHERE capability_id=? AND stream_id=?').get(input.capabilityId,input.streamId);
      if(old){
        if(old.person_id!==input.personId||old.audience!==input.audience||old.entity_id!==entityId)fail('CONFLICT','Stream binding conflicts; create a new conversation binding',409);
        return{
          ...input,entityId
        };
      }
      this.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run(input.capabilityId,input.streamId,input.personId,input.audience,entityId);
      this.adminAudit('stream.bind',{
        ...input,entityId
      });
      return{
        ...input,entityId
      };
    });
  }
  /** A conversation channel: a registered capability with the conversation policy. */
  conversationChannel(capabilityId){
    return typeof capabilityId==='string'&&this.store.db.prepare("SELECT 1 FROM capabilities WHERE id=? AND policy='conversation.v1'").get(capabilityId)!==undefined;
  }
  /** Only for a channel that declares a friend relation (capabilities/channels): its bridge admits a friend as a
   * person with a private conversation. The bridge decides friendship and names the account, its actor and its
   * conversation in the channel's own terms (same trust boundary as actor IDs); Authority only holds them to the
   * channel's namespace and a bounded shape. A new person gets the name `person:<channel>:<account>`, which is
   * never read back for meaning. The entity comes from the owner's binding on that channel, never from the request. */
  admitPerson(capabilityId,input){
    closed(input,['uid','actorId','streamId']);
    const registered=capability(this.store,capabilityId),declared=channel(capabilityId);
    if(registered.policy!=='conversation.v1'||!declared?.friends)fail('FORBIDDEN','This channel admits nobody',403);
    if(typeof input.uid!=='string'||input.uid.length>64||!new RegExp(declared.account,'u').test(input.uid))fail('VALIDATION_ERROR','Invalid account');
    for(const id of [input.actorId,input.streamId])channelId(capabilityId,id);
    return this.store.transaction(()=>{
      const owner=this.store.db.prepare("SELECT s.entity_id AS entityId FROM actors a LEFT JOIN streams s ON s.capability_id=a.capability_id AND s.person_id=a.person_id AND s.audience='private' WHERE a.capability_id=? AND a.person_id=? ORDER BY a.rowid DESC,s.rowid DESC").get(capabilityId,OWNER);
      if(!owner)fail('CONFLICT','Bind the owner before admitting people',409);
      const {actorId,streamId}=input,entityId=owner.entityId??DEFAULT_ENTITY_ID;
      const actor=this.store.db.prepare('SELECT person_id FROM actors WHERE capability_id=? AND actor_id=?').get(capabilityId,actorId),
      stream=this.store.db.prepare('SELECT person_id,audience FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId,streamId);
      const personId=actor?.person_id??`person:${capabilityId}:${input.uid}`;
      if(stream&&(stream.person_id!==personId||stream.audience!=='private'))fail('CONFLICT','Conversation binding conflicts',409);
      if(actor&&stream)return{personId,streamId,admitted:false};
      if(!actor){
        // The cap counts people, whatever channels they are on; an account of someone already known adds nobody.
        if(!this.store.db.prepare('SELECT 1 FROM actors WHERE person_id=? LIMIT 1').get(personId)&&this.#peopleCount()>=MAX_ADMITTED_PEOPLE)fail('PEOPLE_LIMIT','Admitted people limit reached',409);
        this.store.db.prepare('INSERT INTO actors(capability_id,actor_id,person_id) VALUES(?,?,?)').run(capabilityId,actorId,personId);
      }
      if(!stream)this.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run(capabilityId,streamId,personId,'private',entityId);
      this.adminAudit('person.admit',{capabilityId,personId,actorId,streamId,entityId});
      return{personId,streamId,admitted:true};
    });
  }
  /** People other than the owner, each counted once however many accounts and channels they have. */
  #peopleCount(){
    return this.store.db.prepare('SELECT COUNT(DISTINCT person_id) AS n FROM actors WHERE person_id<>?').get(OWNER).n;
  }
  /** Operator only: one account of a channel, with its private conversation, is the same human as a person
   * Authority already knows (their QQ account and their account elsewhere, say). From then on that conversation
   * reads and writes that person's memory; its own dialogue window stays its own. The person must already exist.
   * An account or conversation that belongs to someone else is only moved with `move: true`, and then both go
   * together: an account is never two people's. What the account's former person remembered stays with that
   * former person (memory is not merged). */
  attachAccount(input){
    closed(input,['capabilityId','actorId','streamId','personId','move'],['capabilityId','actorId','streamId','personId']);
    identifier(input.personId);
    if(input.personId===SELF_PERSON||input.personId.startsWith(GROUP_PREFIX))fail('VALIDATION_ERROR','Reserved person');
    if(input.move!==undefined&&typeof input.move!=='boolean')fail('VALIDATION_ERROR','move must be boolean');
    const {capabilityId,actorId,streamId,personId}=input;
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Not a conversation channel',403);
    for(const id of [actorId,streamId])channelId(capabilityId,id);
    return this.store.transaction(()=>{
      const known=this.store.db.prepare("SELECT s.entity_id AS entityId FROM actors a LEFT JOIN streams s ON s.person_id=a.person_id AND s.audience='private' WHERE a.person_id=? ORDER BY s.rowid").get(personId);
      if(!known)fail('VALIDATION_ERROR','Unknown person');
      const actor=this.store.db.prepare('SELECT person_id AS personId FROM actors WHERE capability_id=? AND actor_id=?').get(capabilityId,actorId),
      stream=this.store.db.prepare('SELECT person_id AS personId,audience FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId,streamId);
      if(stream&&stream.audience!=='private')fail('CONFLICT','Not a private conversation',409);
      if(actor?.personId===personId&&stream?.personId===personId)return{capabilityId,actorId,streamId,personId,attached:false,movedFrom:null};
      const from=[actor,stream].find(row=>row&&row.personId!==personId)?.personId??null;
      if(actor&&stream&&actor.personId!==stream.personId&&actor.personId!==personId&&stream.personId!==personId)fail('CONFLICT','Account and conversation belong to different people',409);
      if(from!==null&&input.move!==true)fail('CONFLICT','The account belongs to another person; moving it must be explicit',409);
      // The owner's accounts are bound where the channel is configured; they are never handed to someone else here.
      if(from===OWNER)fail('CONFLICT','The owner\'s account cannot be moved',409);
      if(actor)this.store.db.prepare('UPDATE actors SET person_id=? WHERE capability_id=? AND actor_id=?').run(personId,capabilityId,actorId);
      else this.store.db.prepare('INSERT INTO actors(capability_id,actor_id,person_id) VALUES(?,?,?)').run(capabilityId,actorId,personId);
      if(stream)this.store.db.prepare('UPDATE streams SET person_id=? WHERE capability_id=? AND stream_id=?').run(personId,capabilityId,streamId);
      else this.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run(capabilityId,streamId,personId,'private',known.entityId??DEFAULT_ENTITY_ID);
      this.adminAudit('person.attach',{capabilityId,actorId,streamId,personId,...(from===null?{}:{movedFrom:from})});
      return{capabilityId,actorId,streamId,personId,attached:true,movedFrom:from===null?null:opaquePerson(from)};
    });
  }
  /** Operator only (person-merge.js): two people are the same human. `{from, into}`: what folding `from` into `into`
   * would move and which facts conflict (read-only); the merge itself (every account of `from` attached as above, and
   * its memory moved too); and undoing the newest merge. A merge or an undo while either is in a turn is refused (409). */
  previewPersonMerge(input){
    return mergePreview(this,input);
  }
  mergePeople(input){
    return mergePeople(this,input);
  }
  undoPersonMerge(input){
    return undoMerge(this,input);
  }
  personMerges(){
    return mergeRecords(this);
  }
  /** Inside forgetApply (memory.js): every merge backup is deleted and no merge can be undone any more. */
  forgetInPersonMerges(){
    forgetInMerges(this.store,this.now());
  }
  /** Operator-only listing: people derived from actor bindings (no persons table). */
  listPeople(){
    this.store.check();
    const people=new Map();
    for(const row of this.store.db.prepare('SELECT capability_id AS capabilityId,actor_id AS externalActorId,person_id AS personId FROM actors ORDER BY rowid').all()){
      if(!people.has(row.personId))people.set(row.personId,{personId:row.personId,label:opaquePerson(row.personId),owner:row.personId===OWNER,actors:[],conversations:0});
      people.get(row.personId).actors.push({capabilityId:row.capabilityId,externalActorId:row.externalActorId});
    }
    for(const row of this.store.db.prepare('SELECT person_id AS personId,COUNT(*) AS n FROM streams GROUP BY person_id').all())if(people.has(row.personId))people.get(row.personId).conversations=row.n;
    return{people:[...people.values()],limit:MAX_ADMITTED_PEOPLE,admitted:this.#peopleCount()};
  }
  /** Operator-only listing of bound conversations with their activity and memory epoch. */
  listConversations(){
    this.store.check();
    return this.store.db.prepare(`SELECT s.capability_id AS capabilityId,s.stream_id AS streamId,s.person_id AS personId,s.audience,s.entity_id AS entityId,
      (SELECT COUNT(*) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id AND o.forgotten=0) AS messages,
      (SELECT MAX(json_extract(o.body,'$.at')) FROM observations o WHERE o.capability_id=s.capability_id AND o.stream_id=s.stream_id) AS lastAt
      FROM streams s WHERE s.person_id<>? ORDER BY s.capability_id,s.stream_id`).all(SELF_PERSON).map(row=>({...row,label:opaquePerson(row.personId),owner:row.personId==='person:owner',
      // A group conversation (bound to its own scope key, nobody's): marked so, with its switch.
      ...(row.audience==='shared'&&row.personId===groupKey(row.streamId)?{group:true,enabled:groupFlag(this.store,row.capabilityId,row.streamId)?.enabled===true}:{}),memoryEpoch:this.streamEpoch(this.entity(row.entityId),row.capabilityId,row.streamId)}))
      .sort((a,b)=>(b.lastAt??0)-(a.lastAt??0));
  }
  #groupTables(){
    if(!this.store.groups)fail('CONFLICT','This database has no group tables',409);
  }
  /** Operator only: she starts to listen in one group conversation of a channel that declares groups
   * (capabilities/channels). The conversation is bound as `shared` to its own scope key `group:<streamId>`, which is
   * nobody; the entity comes from the owner's binding on that channel. Who is in the group is the bridge's to report
   * (syncGroupMembers). Enabling sends nothing and needs no pause: no existing conversation is touched. */
  enableGroup(input){
    closed(input,['capabilityId','streamId']);
    const {capabilityId,streamId}=input;
    if(!this.conversationChannel(capabilityId)||channel(capabilityId)?.groups!==true)fail('FORBIDDEN','This channel has no groups',403);
    channelId(capabilityId,streamId);
    this.#groupTables();
    return this.store.transaction(()=>{
      const key=groupKey(streamId),stream=this.store.db.prepare('SELECT person_id,audience FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId,streamId);
      if(stream&&(stream.person_id!==key||stream.audience!=='shared'))fail('CONFLICT','Conversation binding conflicts',409);
      if(!stream){
        const owner=this.store.db.prepare("SELECT s.entity_id AS entityId FROM actors a LEFT JOIN streams s ON s.capability_id=a.capability_id AND s.person_id=a.person_id AND s.audience='private' WHERE a.capability_id=? AND a.person_id=? ORDER BY a.rowid DESC,s.rowid DESC").get(capabilityId,OWNER);
        if(!owner)fail('CONFLICT','Bind the owner before enabling a group',409);
        this.store.db.prepare('INSERT INTO streams(capability_id,stream_id,person_id,audience,entity_id) VALUES(?,?,?,?,?)').run(capabilityId,streamId,key,'shared',owner.entityId??DEFAULT_ENTITY_ID);
      }
      if(groupFlag(this.store,capabilityId,streamId)?.enabled)return{capabilityId,streamId,enabled:true,changed:false};
      this.store.db.prepare('INSERT INTO conversation_flags(capability_id,stream_id,enabled,updated_at) VALUES(?,?,1,?) ON CONFLICT(capability_id,stream_id) DO UPDATE SET enabled=1,updated_at=excluded.updated_at').run(capabilityId,streamId,this.now());
      this.adminAudit('group.enable',{capabilityId,streamId});
      return{capabilityId,streamId,enabled:true,changed:true};
    });
  }
  /** Operator only: she stops answering in that group at once, and its digests are read in no private conversation
   * any more. The binding, the members and everything recorded stay (forgetting is the memory page's). */
  disableGroup(input){
    closed(input,['capabilityId','streamId']);
    const {capabilityId,streamId}=input;
    channelId(capabilityId,streamId);
    this.#groupTables();
    return this.store.transaction(()=>{
      const flag=groupFlag(this.store,capabilityId,streamId);
      // Never enabled: whoever asks is looking at an outdated list.
      if(!flag)fail('CONFLICT','Group not found',409);
      if(!flag.enabled)return{capabilityId,streamId,enabled:false,changed:false};
      this.store.db.prepare('UPDATE conversation_flags SET enabled=0,updated_at=? WHERE capability_id=? AND stream_id=?').run(this.now(),capabilityId,streamId);
      this.adminAudit('group.disable',{capabilityId,streamId});
      return{capabilityId,streamId,enabled:false,changed:true};
    });
  }
  /** Operator only: every group conversation that was ever enabled (of one channel, or of all), with its switch,
   * how many member rows are present, its recorded lines, her last delivered reply and its group digests. */
  listGroups(capabilityId){
    this.store.check();
    if(!this.store.groups)return[];
    if(capabilityId!==undefined)identifier(capabilityId);
    return this.store.db.prepare(`SELECT f.capability_id AS capabilityId,f.stream_id AS streamId,f.enabled,f.updated_at AS updatedAt,
      (SELECT COUNT(*) FROM group_members g WHERE g.capability_id=f.capability_id AND g.stream_id=f.stream_id AND g.left_at IS NULL) AS members,
      (SELECT COUNT(*) FROM observations o WHERE o.capability_id=f.capability_id AND o.stream_id=f.stream_id AND o.forgotten=0) AS messages,
      (SELECT MAX(json_extract(o.body,'$.at')) FROM observations o WHERE o.capability_id=f.capability_id AND o.stream_id=f.stream_id AND json_extract(o.body,'$.role')='assistant') AS lastReplyAt,
      (SELECT COUNT(*) FROM memory_items m WHERE m.person_id=s.person_id AND m.kind='digest' AND m.status='active') AS digests
      FROM conversation_flags f JOIN streams s ON s.capability_id=f.capability_id AND s.stream_id=f.stream_id AND s.audience='shared'
      WHERE (?1 IS NULL OR f.capability_id=?1) ORDER BY f.capability_id,f.stream_id`).all(capabilityId??null).map(row=>({...row,enabled:row.enabled===1,label:opaqueStream(row.capabilityId,row.streamId)}));
  }
  /** A channel's bridge asks, with the channel's credential: the group conversations of that channel she listens in,
   * and the names she answers to there (the current persona's name, then the operator's other names). */
  groupsFor(capabilityId,input={}){
    closed(input,[],[]);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Not a conversation channel',403);
    const name=String(JSON.parse(this.entity(DEFAULT_ENTITY_ID).persona).name??'').trim();
    return{
      groups:this.listGroups(capabilityId).filter(row=>row.enabled&&groupScope(this.store,capabilityId,row.streamId)).map(row=>({streamId:row.streamId})),
      callNames:[...new Set([...(name?[name]:[]),...this.groupSettings().callNames])]
    };
  }
  /** A channel's bridge reports who is in an enabled group of that channel: accounts, in the channel's own terms,
   * each with its group card and since when it has been there (`joinedAt`, ms; absent or 0: unknown, the time it is
   * first reported stands). The bridge says who is in a group as it says who is a friend: the same trust boundary.
   * `complete: true` is the whole roster: a kept account that is not in it has left, and a row is kept only for an
   * account bound to a person or one that already has a row (nothing is kept of someone who never spoke and is
   * nobody here); an empty roster is a failed lookup and changes nothing. `complete: false` names accounts that
   * are speaking now: each gets a row, so what they say can be observed. Coming back after leaving starts a new
   * `joined_at`. Returns each reported account's member label (context.js opaqueMember). */
  syncGroupMembers(capabilityId,input){
    closed(input,['streamId','members','complete']);
    const {streamId,members,complete}=input;
    channelId(capabilityId,streamId);
    if(typeof complete!=='boolean'||!Array.isArray(members)||members.length>GROUP.syncMembers)fail('VALIDATION_ERROR','Invalid member report');
    const seen=new Set();
    for(const member of members){
      closed(member,['actorId','name','joinedAt'],['actorId']);
      channelId(capabilityId,member.actorId);
      if(seen.has(member.actorId))fail('VALIDATION_ERROR','Invalid member report');
      seen.add(member.actorId);
      if(member.name!==undefined&&(typeof member.name!=='string'||member.name.length>256))fail('VALIDATION_ERROR','Invalid member report');
      if(member.joinedAt!==undefined)integer(member.joinedAt);
    }
    this.#groupTables();
    return this.store.transaction(()=>{
      if(!groupScope(this.store,capabilityId,streamId))fail('FORBIDDEN','Not an enabled group',403);
      const now=this.now(),labels=Object.fromEntries(members.map(member=>[member.actorId,opaqueMember(capabilityId,streamId,member.actorId)]));
      if(complete&&!members.length)return{labels,changed:0};
      let changed=0;
      const rows=new Map(this.store.db.prepare('SELECT actor_id AS actorId,name,joined_at AS joinedAt,left_at AS leftAt FROM group_members WHERE capability_id=? AND stream_id=?').all(capabilityId,streamId).map(row=>[row.actorId,row]));
      for(const member of members){
        const old=rows.get(member.actorId),name=memberName(member.name),given=member.joinedAt>0?Math.min(member.joinedAt,now):null;
        if(!old){
          if(complete&&!this.store.db.prepare('SELECT 1 FROM actors WHERE capability_id=? AND actor_id=?').get(capabilityId,member.actorId))continue;
          this.store.db.prepare('INSERT INTO group_members(capability_id,stream_id,actor_id,name,joined_at,first_seen_at,last_seen_at,left_at) VALUES(?,?,?,?,?,?,?,NULL)').run(capabilityId,streamId,member.actorId,name,given??now,now,now);
          changed++;
          continue;
        }
        // Back after leaving: in the group from now (or from when the platform says), not from the first time. The
        // platform's time never reaches back past what Authority saw (a stale roster may report the old join time):
        // back after a leave, it counts only when it is after that leave (otherwise now); still there, it may move the
        // time kept later, never earlier.
        const joinedAt=old.leftAt!==null?given!==null&&given>old.leftAt?given:now:Math.max(given??old.joinedAt,old.joinedAt),kept=member.name===undefined?old.name:name;
        if(old.leftAt!==null||joinedAt!==old.joinedAt||kept!==old.name){
          this.store.db.prepare('UPDATE group_members SET name=?,joined_at=?,left_at=NULL WHERE capability_id=? AND stream_id=? AND actor_id=?').run(kept,joinedAt,capabilityId,streamId,member.actorId);
          changed++;
        }
      }
      if(complete)for(const row of rows.values())if(row.leftAt===null&&!seen.has(row.actorId)){
        this.store.db.prepare('UPDATE group_members SET left_at=? WHERE capability_id=? AND stream_id=? AND actor_id=?').run(now,capabilityId,streamId,row.actorId);
        changed++;
      }
      return{labels,changed};
    });
  }
  /** The settings of group chat: `callNames`, other names she answers to in a group besides the persona's own. */
  groupSettings(){
    const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(GROUP_SETTINGS_KEY),stored=row?JSON.parse(row.value).callNames:[];
    return{callNames:Array.isArray(stored)?stored.filter(name=>typeof name==='string'):[]};
  }
  /** Operator only: `{callNames:[...]}`, at most GROUP.callNames names of GROUP.callNameMin..callNameMax characters
   * each. A one-character name is refused: it would be "called" by ordinary sentences all the time. */
  setGroupSettings(input){
    closed(input,['callNames']);
    if(!Array.isArray(input.callNames))fail('VALIDATION_ERROR','Invalid call names',400,{field:'callNames',rule:'invalid'});
    if(input.callNames.length>GROUP.callNames)fail('VALIDATION_ERROR','Invalid call names',400,{field:'callNames',rule:'maxItems',limit:GROUP.callNames});
    const names=input.callNames.map(value=>{
      if(typeof value!=='string'||/[\p{Cc}\u2028\u2029]/u.test(value))fail('VALIDATION_ERROR','Invalid call name',400,{field:'callNames',rule:'invalid'});
      const name=value.normalize('NFKC').trim(),length=[...name].length;
      if(length<GROUP.callNameMin)fail('VALIDATION_ERROR','Invalid call name',400,{field:'callNames',rule:'minChars',limit:GROUP.callNameMin});
      if(length>GROUP.callNameMax)fail('VALIDATION_ERROR','Invalid call name',400,{field:'callNames',rule:'maxChars',limit:GROUP.callNameMax});
      return name;
    });
    return this.store.transaction(()=>{
      this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(GROUP_SETTINGS_KEY,JSON.stringify({callNames:[...new Set(names)]}));
      return this.groupSettings();
    });
  }
  adminAudit(type,input){
    this.store.audit({
      type,...input,revision:this.store.nextRevision(),at:this.now()
    });
  }
  revisePersona(input){
    closed(input,['entityId','expectedRevision','patch','reason'],['patch','reason']);
    if(input.expectedRevision!==undefined)integer(input.expectedRevision,1);
    text(input.reason,1000);
    jsonValue(input.patch);
    validated(()=>validatePersonaPatch(input.patch));
    return this.store.transaction(()=>{
      const e=this.entity(input.entityId??DEFAULT_ENTITY_ID);
      if(input.expectedRevision!==undefined&&e.persona_revision!==input.expectedRevision)fail('CONFLICT','Persona revision conflicts',409);
      const persona=validated(()=>normalizePersona({
        ...JSON.parse(e.persona),...input.patch
      })),all=this.#cardState();
      // The current card's content is this row; a library that was never written has nothing to note.
      if(all[e.id]){
        all[e.id].cards[all[e.id].currentId].updatedAt=this.now();
        this.#saveCards(all);
      }
      return this.#setPersona(e,persona,{patch:input.patch,reason:input.reason});
    });
  }
  /** Inside a transaction: puts `persona` in force as the next persona revision, with its audit entry. */
  #setPersona(e,persona,audit){
    const personaRevision=e.persona_revision+1;
    this.store.db.prepare('UPDATE entities SET persona=?,persona_revision=? WHERE id=?').run(JSON.stringify(persona),personaRevision,e.id);
    const revision=this.store.nextRevision();
    this.store.audit({
      type:'persona.revision',entityId:e.id,revision,personaRevision,...audit,at:this.now()
    });
    return{
      entityId:e.id,revision,personaRevision,persona
    };
  }
  // Persona cards (see cards.js): the library of every entity under one metadata key.
  #cardState(){
    const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(CARDS_KEY);
    return row?JSON.parse(row.value):{};
  }
  #saveCards(all){
    this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(CARDS_KEY,JSON.stringify(all));
  }
  /** The id of the card whose persona is in force for this entity. */
  currentCardId(entityId=DEFAULT_ENTITY_ID){
    return this.#cardState()[entityId]?.currentId??DEFAULT_CARD_ID;
  }
  #cardView(e,library){
    return{
      entityId:e.id,personaRevision:e.persona_revision,currentId:library.currentId,limit:MAX_PERSONA_CARDS,
      cards:Object.values(library.cards).map(card=>({
        id:card.id,title:card.title,tags:card.tags??[],summary:card.summary??'',current:card.id===library.currentId,
        persona:card.id===library.currentId?JSON.parse(e.persona):card.persona,createdAt:card.createdAt,updatedAt:card.updatedAt
      }))
    };
  }
  /** A card change that leaves the persona in force alone: recorded, but the world revision does not move. */
  #cardAudit(type,e,entry){
    this.store.audit({
      type,entityId:e.id,...entry,revision:this.store.get('revision'),at:this.now()
    });
  }
  listPersonaCards(input={}){
    closed(input,['entityId'],[]);
    const e=this.entity(input.entityId??DEFAULT_ENTITY_ID);
    return this.#cardView(e,this.#cardState()[e.id]??initialLibrary());
  }
  /** A new card, never current: a copy of `copyFrom`'s persona, or the built-in default persona. */
  createPersonaCard(input){
    closed(input,['entityId','title','tags','summary','copyFrom'],['title']);
    const title=cardTitle(input.title),tags=input.tags===undefined?[]:cardTags(input.tags),summary=input.summary===undefined?'':cardSummary(input.summary);
    if(input.copyFrom!==undefined)identifier(input.copyFrom);
    return this.store.transaction(()=>{
      const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),all=this.#cardState(),library=all[e.id]??=initialLibrary();
      if(Object.keys(library.cards).length>=MAX_PERSONA_CARDS)fail('CONFLICT','Persona card limit reached',409);
      const source=input.copyFrom===undefined?undefined:library.cards[input.copyFrom];
      if(input.copyFrom!==undefined&&!source)fail('NOT_FOUND','Persona card not found',404);
      const id=`card:${randomUUID()}`,at=this.now(),
      persona=!source?validated(()=>normalizePersona({})):source.id===library.currentId?JSON.parse(e.persona):source.persona;
      library.cards[id]={id,title,tags,summary,persona,createdAt:at,updatedAt:at};
      this.#saveCards(all);
      this.#cardAudit('persona.card.created',e,{cardId:id,title,...(source?{copyFrom:source.id}:{})});
      return{id,...this.#cardView(e,library)};
    });
  }
  /** Changes a card's title, tags or summary and/or edits its persona. Editing the current card's persona is a
   * persona revision like revisePersona (`expectedRevision` applies to it); nothing else here changes what a
   * conversation reads. */
  updatePersonaCard(input){
    closed(input,['entityId','id','title','tags','summary','patch','expectedRevision','reason'],['id','reason']);
    identifier(input.id);
    text(input.reason,1000);
    if(['title','tags','summary','patch'].every(key=>input[key]===undefined))fail('VALIDATION_ERROR','Nothing to change');
    const title=input.title===undefined?undefined:cardTitle(input.title),tags=input.tags===undefined?undefined:cardTags(input.tags),summary=input.summary===undefined?undefined:cardSummary(input.summary);
    if(input.expectedRevision!==undefined)integer(input.expectedRevision,1);
    if(input.patch!==undefined){
      jsonValue(input.patch);
      validated(()=>validatePersonaPatch(input.patch));
    }
    return this.store.transaction(()=>{
      const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),all=this.#cardState(),library=all[e.id]??=initialLibrary(),card=library.cards[input.id];
      if(!card)fail('NOT_FOUND','Persona card not found',404);
      const current=card.id===library.currentId;
      if(input.expectedRevision!==undefined&&e.persona_revision!==input.expectedRevision)fail('CONFLICT','Persona revision conflicts',409);
      if(title!==undefined)card.title=title;
      if(tags!==undefined)card.tags=tags;
      if(summary!==undefined)card.summary=summary;
      const persona=input.patch===undefined?undefined:validated(()=>normalizePersona({
        ...(current?JSON.parse(e.persona):card.persona),...input.patch
      }));
      if(persona&&!current)card.persona=persona;
      card.updatedAt=this.now();
      this.#saveCards(all);
      if(persona&&current)this.#setPersona(e,persona,{patch:input.patch,reason:input.reason,cardId:card.id});
      else this.#cardAudit('persona.card.updated',e,{cardId:card.id,...(title===undefined?{}:{title}),...(persona?{fields:Object.keys(input.patch)}:{})});
      return{id:card.id,...this.#cardView(this.entity(e.id),library)};
    });
  }
  deletePersonaCard(input){
    closed(input,['entityId','id'],['id']);
    identifier(input.id);
    return this.store.transaction(()=>{
      const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),all=this.#cardState(),library=all[e.id]??=initialLibrary();
      if(!library.cards[input.id])fail('NOT_FOUND','Persona card not found',404);
      if(input.id===library.currentId)fail('CONFLICT','The current persona card cannot be deleted',409);
      delete library.cards[input.id];
      this.#saveCards(all);
      this.#cardAudit('persona.card.deleted',e,{cardId:input.id});
      return this.#cardView(e,library);
    });
  }
  /** Makes a card the current one: its persona comes into force as the next persona revision. The card that
   * was current keeps the persona that was in force. Activating the current card changes nothing. */
  activatePersonaCard(input){
    closed(input,['entityId','id','expectedRevision','reason'],['id','reason']);
    identifier(input.id);
    text(input.reason,1000);
    if(input.expectedRevision!==undefined)integer(input.expectedRevision,1);
    return this.store.transaction(()=>{
      const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),all=this.#cardState(),library=all[e.id]??=initialLibrary(),card=library.cards[input.id];
      if(!card)fail('NOT_FOUND','Persona card not found',404);
      if(input.expectedRevision!==undefined&&e.persona_revision!==input.expectedRevision)fail('CONFLICT','Persona revision conflicts',409);
      if(card.id===library.currentId)return{changed:false,...this.#cardView(e,library)};
      const from=library.currentId;
      library.cards[from].persona=JSON.parse(e.persona);
      library.currentId=card.id;
      this.#saveCards(all);
      this.#setPersona(e,card.persona,{card:{from,to:card.id},reason:input.reason});
      return{changed:true,...this.#cardView(this.entity(e.id),library)};
    });
  }
  /** The card bundle last imported from the persona inbox (persona-inbox.js): `{sha256, importedAt}`, or null. */
  personaInboxImported(){
    const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(INBOX_KEY);
    return row?JSON.parse(row.value):null;
  }
  /** Operator only, after the console has written an inbox bundle through the card operations: remembers its sha256
   * so the same file is not offered again. Changes no card and no persona. */
  markPersonaInboxImported(input){
    closed(input,['sha256'],['sha256']);
    if(typeof input.sha256!=='string'||!/^[a-f0-9]{64}$/.test(input.sha256))fail('VALIDATION_ERROR','Invalid sha256',400,{field:'sha256',rule:'invalid'});
    return this.store.transaction(()=>{
      const value={sha256:input.sha256,importedAt:this.now()};
      this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(INBOX_KEY,JSON.stringify(value));
      this.store.audit({type:'persona.inbox.imported',sha256:value.sha256,revision:this.store.get('revision'),at:value.importedAt});
      return value;
    });
  }
  /** Read-only: the persona block a patch would render into context, and the persona budget it must fit. */
  previewPersona(input){
    closed(input,['entityId','patch'],['patch']);
    jsonValue(input.patch);
    validated(()=>validatePersonaPatch(input.patch));
    const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),
    text=personaContextText(validated(()=>normalizePersona({...JSON.parse(e.persona),...input.patch})));
    return{text,chars:text.length,limit:personaBudget(DEFAULT_CONTEXT_CHARS)};
  }
  contentScope(capabilityId, input) {
    closed(input, ['streamId', 'memoryEpoch', 'sourceEventId'], ['streamId', 'memoryEpoch']);
    identifier(input.streamId); integer(input.memoryEpoch);
    if (capability(this.store, capabilityId).policy !== 'conversation.v1') fail('FORBIDDEN', 'Content capability is not granted', 403);
    const scope = contextScope(this.store, capabilityId, input.streamId), entity = this.entity(scope.entityId), world = this.worldStatus(), memoryEpoch = this.streamEpoch(entity, capabilityId, input.streamId);
    if (world.paused || memoryEpoch !== input.memoryEpoch) fail('CONFLICT', 'Content scope is paused or retired', 409);
    if (input.sourceEventId !== undefined) {
      identifier(input.sourceEventId);
      const source = this.store.db.prepare('SELECT body,forgotten FROM observations WHERE capability_id=? AND stream_id=? AND event_id=?').get(capabilityId, input.streamId, input.sourceEventId);
      if (!source || source.forgotten || !resolveIdentity(this.store, capabilityId, JSON.parse(source.body)).confirmed) fail('FORBIDDEN', 'Content source is unavailable', 403);
    }
    return { ...this.tagged(scope), capabilityId, memoryEpoch, worldRevision: world.revision };
  }
  /** `night` (the route /v1/sleep/observe, a private message of the person): only while she is asleep, settled in the
   * same transaction (initiations.js `asleepNow`), so a message is either kept for her morning or answered, never
   * neither: `{asleep:false}` and nothing is written when she is awake; otherwise the answer of an observation with
   * `asleep:true`. */
  observe(capabilityId,input,night=false){
    capability(this.store,capabilityId);
    closed(input,['eventId','streamId','actorId','role','text','at','origin','confidence'], ['eventId','streamId','actorId','role','text','at']);
    // `screen-ocr`: the text was read off a screen by OCR (a channel without platform text, e.g. WeChat); `confidence`
    // (0..1, only with it) is how sure the reader was. Kept with the observation as it came; review (policies.js) reads it.
    if (input.origin !== undefined) enumeration(input.origin, ['attachment','screen-ocr']);
    if (input.confidence !== undefined && (input.origin !== 'screen-ocr' || typeof input.confidence !== 'number' || !(input.confidence >= 0 && input.confidence <= 1))) fail('VALIDATION_ERROR','confidence is a number in 0..1, only with origin screen-ocr');
    for(const f of ['eventId','streamId','actorId'])identifier(input[f]);
    enumeration(input.role,['user','assistant','external']);
    text(input.text,32000);
    integer(input.at);
    const encoded=canonical(input);
    if(night&&(!this.conversationChannel(capabilityId)||input.role!=='user'))fail('VALIDATION_ERROR','Only a message of the person is kept for the morning');
    return this.store.transaction(()=>{
      if(night&&this.store.db.prepare('SELECT audience FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId,input.streamId)?.audience!=='private')fail('VALIDATION_ERROR','Only a private message is kept for the morning');
      if(night&&!this.asleepNow())return{asleep:false};
      const kept=this.#observeRow(capabilityId,input,encoded);
      // A line of hers, new: in a lively private conversation it may lead to her own next line (initiations.js).
      if(!night&&input.role==='assistant'&&!kept.duplicate)this.followupAfterReply(capabilityId,input.streamId);
      return night?{...kept,asleep:true}:kept;
    });
  }
  #observeRow(capabilityId,input,encoded){
    {
      const binding = this.store.db.prepare('SELECT entity_id,person_id,audience FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId, input.streamId);
      // Her own conversation holds no observation: nobody speaks in it and nothing in it is sent.
      if (binding?.person_id === SELF_PERSON) fail('FORBIDDEN', 'Nothing is observed in her own conversation', 403);
      // A group conversation: nothing while it is switched off, and a person's line only from a present member.
      const flag = binding?.audience === 'shared' ? groupFlag(this.store, capabilityId, input.streamId) : undefined;
      if (flag) {
        if (!groupScope(this.store, capabilityId, input.streamId)) fail('FORBIDDEN', 'This group is not enabled', 403);
        if (input.role === 'user' && !this.store.db.prepare('SELECT 1 FROM group_members WHERE capability_id=? AND stream_id=? AND actor_id=? AND left_at IS NULL').get(capabilityId, input.streamId, input.actorId)) fail('FORBIDDEN', 'Not a member of this group', 403);
      }
      const tombstone = this.store.db.prepare('SELECT observation_id FROM source_tombstones WHERE entity_id=? AND capability_id=? AND stream_id=? AND event_id=?').get(binding?.entity_id ?? DEFAULT_ENTITY_ID, capabilityId, input.streamId, input.eventId);
      if (tombstone) return { observationId: tombstone.observation_id, duplicate: true, forgotten: true };
      const previous=this.store.db.prepare('SELECT * FROM observations WHERE capability_id=? AND stream_id=? AND event_id=?').get(capabilityId,input.streamId,input.eventId);
      if(previous){
        if(previous.forgotten)return{
          observationId:previous.id,duplicate:true,forgotten:true
        };
        if(previous.canonical!==encoded)fail('CONFLICT','Event identifier reused with different content',409);
        return{
          observationId:previous.id,duplicate:true
        };
      }
      const stream=this.store.db.prepare('SELECT entity_id FROM streams WHERE capability_id=? AND stream_id=?').get(capabilityId,input.streamId);
      const entityId=stream?.entity_id??DEFAULT_ENTITY_ID,id=randomUUID();
      this.store.db.prepare('INSERT INTO observations(id,capability_id,stream_id,event_id,canonical,body,entity_id) VALUES(?,?,?,?,?,?,?)').run(id,capabilityId,input.streamId,input.eventId,encoded,JSON.stringify(input),entityId);
      if(flag&&input.role==='user')this.store.db.prepare('UPDATE group_members SET last_seen_at=? WHERE capability_id=? AND stream_id=? AND actor_id=?').run(this.now(),capabilityId,input.streamId,input.actorId);
      return{
        observationId:id,duplicate:false
      };
    }
  }
  submit(capabilityId,input){
    capability(this.store,capabilityId);
    closed(input,['proposalId','observationId','type','payload']);
    identifier(input.proposalId);
    // Reserved for facts Authority itself queues from a consolidation commit.
    if(input.proposalId.startsWith(BACKGROUND_PROPOSAL))fail('VALIDATION_ERROR','Reserved proposal identifier');
    identifier(input.observationId);
    validated(()=>validatePayload(input.type,input.payload));
    // A fact's alias words (the conversation's `remember`): within consolidation's bounds, and each word the retention
    // guard refuses left out alone (none left: no field), so the proposal is reviewed on what it would store.
    if(Object.hasOwn(input.payload,'aliases')){
      if(input.type!=='fact.report'||!validAliases(input.payload.aliases))fail('VALIDATION_ERROR','aliases are out of bounds');
      const{aliases,...rest}=input.payload,kept=[...new Set(keptAliases(aliases))];
      input={...input,payload:kept.length?{...rest,aliases:kept}:rest};
    }
    const encoded=canonical(input);
    return this.store.transaction(()=>{
      const previous=this.store.db.prepare('SELECT * FROM inbox WHERE capability_id=? AND proposal_id=?').get(capabilityId,input.proposalId);
      if(previous){
        if(!previous.forgotten&&previous.canonical!==encoded)fail('CONFLICT','Proposal reused with different content',409);
        return JSON.parse(previous.receipt);
      }
      const observation=this.store.db.prepare('SELECT * FROM observations WHERE id=?').get(input.observationId);
      if(!observation||observation.capability_id!==capabilityId||observation.forgotten)fail('FORBIDDEN','Observation unavailable',403);
      const policy=capability(this.store,capabilityId).policy,paused=this.worldStatus().paused,receipt={
        proposalId:input.proposalId,status:paused?'rejected':'pending',policy,...(paused?{
          revision:this.store.nextRevision(),reason:'world_paused'
        }
        :{})
      };
      this.store.db.prepare('INSERT INTO inbox(capability_id,proposal_id,observation_id,canonical,body,policy,status,receipt,entity_id) VALUES(?,?,?,?,?,?,?,?,?)').run(capabilityId,input.proposalId,input.observationId,encoded,JSON.stringify(input),policy,receipt.status,JSON.stringify(receipt),observation.entity_id);
      if(paused)this.store.audit({
        type:'proposal.resolved',capabilityId,proposalId:input.proposalId,observationId:input.observationId,entityId:observation.entity_id,revision:receipt.revision,status:'rejected',reason:'world_paused',effects:[]
      });
      return receipt;
    });
  }
  getReceipt(capabilityId,proposalId){
    capability(this.store,capabilityId);
    identifier(proposalId);
    const row=this.store.db.prepare('SELECT receipt FROM inbox WHERE capability_id=? AND proposal_id=?').get(capabilityId,proposalId);
    return row?JSON.parse(row.receipt):null;
  }
  processPending(input={}){
    closed(input,['limit'],[]);
    const limit=integer(input.limit===undefined?32:input.limit,1,256);
    if(this.processing)fail('CONFLICT','Reviewer is already processing',409);
    if(this.store.get('state').world.paused)return[];
    this.processing=true;
    try{
      return this.store.db.prepare("SELECT seq FROM inbox WHERE status='pending' ORDER BY seq LIMIT ?").all(limit).map(({
        seq
      })=>this.store.transaction(()=>{
        const row=this.store.db.prepare('SELECT * FROM inbox WHERE seq=?').get(seq),source=this.store.db.prepare('SELECT * FROM observations WHERE id=?').get(row.observation_id),observation={
          ...JSON.parse(source.body),id:source.id
        };
         const alreadyAppraised=Boolean(this.store.db.prepare("SELECT 1 FROM memory_items m JOIN memory_sources s ON m.id=s.memory_id WHERE m.entity_id=? AND m.collection='appraisals' AND s.observation_id=? LIMIT 1").get(row.entity_id,source.id));
         const identity = resolveIdentity(this.store, row.capability_id, observation);
        // Extracted by consolidation, after the conversation: it ranks below a fact proposed in the
        // conversation and never replaces a pinned fact or one recorded from words at least as recent.
        const background=row.proposal_id.startsWith(BACKGROUND_PROPOSAL);
        let decision=source.forgotten?{
          status:'rejected',reason:'source_forgotten',effects:[]
        }
        : identity.stream && identity.stream.entityId !== row.entity_id ? { status: 'rejected', reason: 'source_entity_mismatch', effects: [] }
        :review({
          policy:row.policy,proposal:JSON.parse(row.body),observation,identity,state:{
            alreadyAppraised,
            // For an intent: the time it is reviewed at and how many unsettled ones this person already has.
            ...(JSON.parse(row.body).type==='intent.note'?{now:this.now(),openIntents:identity.stream?this.openIntentCount(row.entity_id,identity.stream.personId):0,undatedDays:this.memorySettings().maintainById?INTENT.settledFallbackDays:INTENT.undatedDays,
              // A timed one: how many unsettled timed ones this person has, and whether its time falls in her night.
              ...(JSON.parse(row.body).payload?.at!==undefined?{openTimed:identity.stream?this.openTimedCount(row.entity_id,identity.stream.personId):0,atInNight:this.timedInNight(parseAt(JSON.parse(row.body).payload.at),JSON.parse(row.body).payload.repeat??'once')}:{})}:{})
          }
        });
        if(background&&decision.effects.some(effect=>effect.collection==='facts'&&this.store.db.prepare("SELECT pinned,json_extract(body,'$.evidence.at') AS at FROM memory_items WHERE entity_id=? AND collection='facts' AND person_id=? AND json_extract(body,'$.key')=? AND status='active'").all(row.entity_id,effect.personId,effect.key).some(old=>old.pinned||old.at>=observation.at)))decision={
          status:'rejected',reason:'newer_fact_kept',effects:[]
        };
        const revision=this.store.nextRevision(),at=this.now(),worldAt=this.worldStatus().worldNow;
         const effects=decision.effects.map(({
          collection,aliases,...effect
        })=>{
          const entry={
            ...effect,id:randomUUID(),capabilityId:row.capability_id,proposalId:row.proposal_id,revision,at,
            // A note about herself (self.note) is subjective: it carries the persona card it was written under (cards.js).
            ...(collection==='notes'&&SELF_NOTE_KINDS.includes(effect.kind)?{cardId:this.currentCardId(row.entity_id)}:{})
          };
           if(collection==='facts')for(const old of this.store.db.prepare("SELECT id FROM memory_items WHERE entity_id=? AND collection='facts' AND person_id=? AND json_extract(body,'$.key')=? AND status='active'").all(row.entity_id,entry.personId,entry.key)){
            this.store.db.prepare("UPDATE memory_items SET status='superseded',superseded_by=? WHERE id=?").run(entry.id,old.id);
            this.store.db.prepare('DELETE FROM memory_tokens WHERE memory_id=?').run(old.id);
          }
          this.store.insertMemory(row.entity_id,collection,entry,worldAt,{...(background&&collection==='facts'?{importance:0.7}:{}),...(aliases?{aliases}:{})});
          return{
            collection,id:entry.id
          };
        });
         const receipt={
          proposalId:row.proposal_id,status:decision.status,revision,policy:row.policy,...(decision.reason?{
            reason:decision.reason
          }
          :{})
        };
        this.store.db.prepare('UPDATE inbox SET status=?,receipt=? WHERE seq=?').run(receipt.status,JSON.stringify(receipt),seq);
        this.store.audit({
          type:'proposal.resolved',entityId:row.entity_id,capabilityId:row.capability_id,proposalId:row.proposal_id,observationId:source.id,policy:row.policy,revision,at,status:decision.status,...(decision.reason?{
            reason:decision.reason
          }
          :{}),effects
        });
        return receipt;
      }));
    }
    finally{
      this.processing=false;
    }
  }
  context(capabilityId,input){
    closed(input,['streamId','query','recent','budgetChars','exclude','profile','selfDoc','zest','windowFromAt'],['streamId']);
    // `recent`: the conversation's earlier lines before the query, oldest first (both sides, as the executor has them).
    // Their words are asked by too, below the query's own (memory.js queryWeights).
    if(input.recent!==undefined&&(!Array.isArray(input.recent)||input.recent.length>RECENT_LINES))fail('VALIDATION_ERROR','recent must be a list of at most '+RECENT_LINES+' lines');
    for(const line of input.recent??[])text(line,RECENT_CHARS);
    if(input.profile!==undefined&&typeof input.profile!=='boolean')fail('VALIDATION_ERROR','profile must be boolean');
    if(input.selfDoc!==undefined&&typeof input.selfDoc!=='boolean')fail('VALIDATION_ERROR','selfDoc must be boolean');
    if(input.zest!==undefined&&typeof input.zest!=='boolean')fail('VALIDATION_ERROR','zest must be boolean');
    if(input.windowFromAt!==undefined)integer(input.windowFromAt);
    const registered=capability(this.store,capabilityId),
    scope=contextScope(this.store,capabilityId,input.streamId),
    e=this.entity(scope.entityId),
    query=input.query===undefined?'':input.query;
    text(query,2000,true);
    // A group conversation that is switched off is read by nobody; an enabled one is a `group` scope (below).
    const flag=scope.audience==='shared'?groupFlag(this.store,capabilityId,input.streamId):undefined,
    group=flag!==undefined&&groupScope(this.store,capabilityId,input.streamId)!==null;
    if(flag&&!group)fail('FORBIDDEN','This group is not enabled',403);
    // `windowFromAt`: when the oldest run the executor still replays for this conversation began. Dialogue
    // before it has left the window and may be consolidated; a digest of this conversation is only read back when the
    // dialogue it covers ended before it (without it no digest is returned: the original may still be replayed). A
    // digest of another private conversation of the same person is not held back by it: it is not replayed here.
    // An enabled group reports its window the same way, for its own group digests.
    const windowFromAt=input.windowFromAt!==undefined&&(scope.audience==='private'||group)&&registered.policy==='conversation.v1'?Math.min(input.windowFromAt,this.now()):undefined;
    if(windowFromAt!==undefined){
      const key=`${capabilityId}\u0000${input.streamId}`;
      if(this.windows.get(key)!==windowFromAt){
        this.windows.set(key,windowFromAt);
        this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(WINDOWS_KEY,JSON.stringify(Object.fromEntries(this.windows)));
      }
      // Lines that have left the window and are not consolidated yet are in no digest: the ceiling record counts it.
      const gap=this.windowGap(e.id,capabilityId,input.streamId,windowFromAt);
      if(gap)this.ceilingHit('context.window_gap',{lines:gap});
    }
    // `exclude`: IDs the caller already shows the model (the executor's persisted notes); never retrieved again.
    const exclude=input.exclude??[];
    if(!Array.isArray(exclude)||exclude.length>MAX_CONTEXT_EXCLUDE)fail('VALIDATION_ERROR','exclude must be a bounded list of memory IDs');
    exclude.forEach(identifier);
    // Continuation: this person's newest digests of dialogue this conversation does not replay, for the run's note. Outside
    // `budgetChars` and the retrieval cap; what it shows is not retrieved as well.
    // Her feeling in a digest is shown only to the card it was written under (cards.js).
    const continuation=renderContinuation(this.continuationEntries(scope,registered.policy,windowFromAt,exclude),CONTINUATION_CHARS,this.currentCardId(e.id));
    // A person's own private conversation on a conversation channel (not a group, not her own, not a learning
    // capability): the only place anything of hers (`person:self`) is shown outside her own conversation, and only by
    // this path, never by retrieval (NOT_SELF still holds there).
    const personal=scope.audience==='private'&&!group&&scope.personId!==SELF_PERSON&&registered.policy==='conversation.v1';
    // `profile`: also return this person's standing profile (outside `budgetChars`); what it shows is not retrieved.
    // In a person's own private conversation it is their portrait (portrait.js) with their pinned facts after it, when
    // something of the portrait may be shown; otherwise, as before, their facts line by line.
    // Also in a person's own private conversation, and nowhere else: their relations with others she talks with
    // (relations.js), right after the portrait.
    const entries=input.profile?this.profileEntries(scope,registered.policy):[],portrait=input.profile&&personal?this.portraitShown(e.id,scope.personId):null,
    relations=input.profile&&personal?this.relationsShown(e.id,scope.personId):[],
    profile=portrait?renderPortrait(portrait,entries.filter(entry=>entry.pinned),PROFILE_CHARS,relations):renderProfile(entries,PROFILE_CHARS,relations);
    // What did not fit is left to retrieval; the ceiling record counts it (ceilings.js).
    if(continuation.skipped)this.ceilingHit('context.continuation',{skipped:continuation.skipped,budget:CONTINUATION_CHARS});
    if(profile.cut)this.ceilingHit('context.portrait',{sentences:portrait.sentences.length});
    if(profile.relationsSkipped)this.ceilingHit('context.relations',{skipped:profile.relationsSkipped,relations:relations.length});
    if(profile.skipped)this.ceilingHit(portrait?'context.profile_pinned':'context.profile',{skipped:profile.skipped,entries:entries.length});
    // `selfDoc`: also return her self document (the current persona card's current version) for the system text.
    // Outside `budgetChars`; the same bytes all day unless a new version is written (at most one a night).
    const selfDoc=renderSelfDoc(input.selfDoc===true&&personal?this.currentSelfDoc(e.id,this.currentCardId(e.id)):null);
    // `zest`: when this conversation is lively now (zest.js), her own views and wonders for this run's note, on the
    // run it begins and when a new one appears; '' otherwise. Never while the world is paused.
    const zest=input.zest===true&&personal&&!this.worldStatus().paused?this.#zest(e,capabilityId,input.streamId,scope.personId):{text:'',ids:[]};
    const budget=integer(input.budgetChars===undefined?DEFAULT_CONTEXT_CHARS:input.budgetChars,0,16000),
    // The operator's switch (`recentTurns`, on unless turned off): off, the earlier lines are not asked by (as before them).
    recent=this.conversationSettings().recentTurns?input.recent??[]:[],
    matched=this.candidates(scope,registered.policy,query,64,{exclude:[...exclude,...profile.ids,...continuation.ids],digestsBefore:windowFromAt,recent}),
    // Asked by earlier lines alone (her wake-up or work time, her own next line in a lively chat): what they match first,
    // then, while there is room, what an empty query gave before them (the newest of what this scope may see).
    rows=!query.trim()&&recent.length&&matched.length<RETRIEVED_ITEMS?[...matched,...this.candidates(scope,registered.policy,'',64,{exclude:[...exclude,...profile.ids,...continuation.ids,...matched.map(row=>row.id)],digestsBefore:windowFromAt})]:matched,
    // The best-ranked few only; what is left out was not injected and can come in on a later call.
    // A group digest shown in a member's private conversation says which member label in it is that person (`you`).
    shown=rows.slice(0,RETRIEVED_ITEMS).map(row=>{const you=this.memberLabel(scope,row);return you?{...row,you}:row;}),
    {sections,...rendered}=renderContextParts(JSON.parse(e.persona),shown,budget),
    injected=new Set(sections.flatMap(section=>section.ids)),
    result={
      revision:this.store.get('revision'),
      entityId:e.id,
      // The channel this conversation is on (the caller's own capability): the executor picks the channel's part of the system message by it.
      capabilityId,
      // Her own conversation (wake.js): the executor runs her private wake-up there and nothing else, and never anywhere else.
      ...(scope.personId===SELF_PERSON?{own:true}:{}),
      // Her work time is out there now (work.js): the executor runs it with her workspace, in a session of its own.
      ...(scope.personId===SELF_PERSON&&this.workOut(capabilityId,input.streamId)?{work:true}:{}),
      // An enabled group conversation: the executor runs a group turn there and nothing else, and never anywhere else.
      ...(group?{group:true}:{}),
      memoryEpoch:this.streamEpoch(e,capabilityId,input.streamId),
      personaRevision:e.persona_revision,
      // `text` is the whole context; personaText/memoryText are the same content apart (stable / per-query).
      ...rendered,
      // The entries rendered into memoryText, so the caller can pass them back as `exclude`.
      memoryIds:[...injected],
      // Stable for a person until their pinned items or facts change (with a portrait: until it changes, at most once a
      // night, a pinned fact changes or a source of one of its sentences goes); '' unless `profile` was asked for.
      profileText:profile.text,
      // Her self document; '' unless `selfDoc` was asked for in a person's private conversation and there is one.
      selfText:selfDoc.text,
      // Her own material while the conversation is lively (zest.js), for this run's note, and the IDs it shows.
      zestText:zest.text,
      zestIds:zest.ids,
      // '' unless this is the person's own private conversation and `windowFromAt` was given. The caller keeps
      // `continuationIds` with the note it shows them in and passes them back as `exclude`, like `memoryIds`.
      continuationText:continuation.text,
      continuationIds:continuation.ids,
      // Whether everyday chat thinks (the console's switch, off by default). The executor decides each run's thinking
      // with it; runs she starts herself think regardless.
      chatThinking:this.conversationSettings().chatThinking,
      // Whether the executor offers the unified memory tools (`recall`, `remember`) in place of companion_scope (the
      // console's switch, on by default; kept for one release).
      unifiedRecall:this.conversationSettings().unifiedRecall,
      // With the tag the person's paid calls are counted under, when they have one (spendTag).
      scope:this.tagged(scope),
      world:this.worldStatus()
    };
    // Injection trace: which entries this response carried, by ID and size only. No memory text, no
    // query text, no raw stream or person ID (they hold account numbers). A call that rendered nothing
    // (the executor's pause/epoch probe asks for a 1-character budget) is not an injection.
    if(rendered.text){
      this.traces.push({
        seq:++this.traceSeq,at:this.now(),capabilityId,stream:opaqueStream(capabilityId,input.streamId),person:opaquePerson(scope.personId),owner:scope.personId==='person:owner',audience:scope.audience,
        entityId:e.id,memoryEpoch:result.memoryEpoch,revision:result.revision,personaRevision:result.personaRevision,
        queryChars:query.length,recentLines:recent.length,budgetChars:budget,candidates:rows.length,
        chars:{total:rendered.text.length,persona:rendered.personaText.length,memory:rendered.memoryText.length,profile:profile.text.length,continuation:continuation.text.length,self:selfDoc.text.length,zest:zest.text.length},
        sections,profile:profile.ids,continuation:continuation.ids,self:selfDoc.id?[selfDoc.id]:[],zest:zest.ids,
        // How well each injected entry matched: the distinct query tokens, and how many of them each entry holds.
        queryTokens:Math.min(64,new Set(tokenize(query)).size),hits:Object.fromEntries(shown.filter(row=>injected.has(row.id)).map(row=>[row.id,row.hits]))
      });
      if(this.traces.length>TRACE_LIMIT)this.traces.shift();
    }
    return result;
  }
  /** The world's conversation settings: `chatThinking`, whether everyday chat thinks (off unless the operator turned
   * it on). Read by every context() call. */
  /** `scope` with `spendTag` for the person of a private conversation other than the owner: what the model gateway
   * counts their spend under (for the owner's view by person only; it never stops them). A keyed hash of the person and the Beijing day, so the gateway can
   * neither tell who it is nor link two days. None for the owner, her own conversation or a group. */
  tagged(scope){
    if(scope.audience!=='private'||scope.personId===OWNER||scope.personId===SELF_PERSON)return scope;
    return{...scope,spendTag:this.#spendTag(scope.personId,beijingDay(this.now()),true)};
  }
  /** A person's tag for a Beijing day. Without `create`, null while no key was ever made (then nobody has a tag). */
  #spendTag(personId,day,create){
    const read=()=>this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(SPEND_TAG_KEY);
    let row=read();
    if(!row&&!create)return null;
    if(!row){
      this.store.db.prepare('INSERT OR IGNORE INTO metadata(key,value) VALUES(?,?)').run(SPEND_TAG_KEY,JSON.stringify(randomBytes(32).toString('base64url')));
      row=read();
    }
    return createHmac('sha256',JSON.parse(row.value)).update(`${day}\u0000${personId}`).digest().subarray(0,16).toString('base64url');
  }
  /** A conversation channel's credential, before a turn of `streamId` (a conversation of the caller's own channel)
   * starts: the person of that conversation, as Authority's binding says, has one turn at a time on all channels
   * (turns.js). A group conversation is nobody's and is always granted, without a lease. */
  turnBegin(capabilityId,input){
    closed(input,['streamId','requestId'],['streamId','requestId']);
    identifier(input.streamId); identifier(input.requestId);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Turns are taken by conversation channels',403);
    return this.turnLeases.begin(capabilityId,contextScope(this.store,capabilityId,input.streamId),input.requestId);
  }
  /** The same channel's lease, still under way (renewed) or over (ended; idempotent). A lease of another channel, or
   * one taken over or lapsed and taken, is neither. */
  turnRenew(capabilityId,input){
    closed(input,['leaseId'],['leaseId']); identifier(input.leaseId);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Turns are taken by conversation channels',403);
    return this.turnLeases.renew(capabilityId,input.leaseId);
  }
  turnEnd(capabilityId,input){
    closed(input,['leaseId'],['leaseId']); identifier(input.leaseId);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Turns are taken by conversation channels',403);
    return this.turnLeases.end(capabilityId,input.leaseId);
  }
  /** A conversation channel's credential: the day's cap (`kind`: `budget_exhausted`, the only one) stopped a turn in
   * `streamId`, a conversation of the caller's own channel. The first report of a Beijing day queues one fixed notice
   * to the owner (initiations.js queueOwnerNotice); any later one changes nothing. The answer says only that. */
  limitsHit(capabilityId,input){
    closed(input,['streamId','kind'],['streamId','kind']);
    identifier(input.streamId);
    enumeration(input.kind,LIMIT_KINDS);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Limits are reported by conversation channels',403);
    contextScope(this.store,capabilityId,input.streamId);
    return this.store.transaction(()=>({recorded:this.queueOwnerNotice(input.kind)}));
  }
  /** A fixed ceiling was reached here (ceilings.js): one log line with its numbers, one count under its name. Never
   * throws: the record is only for seeing. */
  ceilingHit(name,numbers={}){
    try{ if(!CEILINGS.authority.includes(name))return; this.log(ceilingLine(name,numbers)); recordCeiling(this.store,name,this.now()); }catch{}
  }
  /** A ceiling reached by a memory worker (`party` 'maintenance') or a channel's bridge or executor ('channel'): the
   * name only, from that party's list; the reporting process wrote its own log line. */
  ceilingReport(party,input){
    closed(input,['name'],['name']);
    enumeration(input.name,CEILINGS[party]??[]);
    this.store.transaction(()=>recordCeiling(this.store,input.name,this.now()));
    return{recorded:true};
  }
  /** Operator only: the ceiling record of the kept days. */
  ceilingsView(){ return ceilingsView(this.store,this.now()); }
  /** The people a spend tag may stand for: everyone bound on a channel, other than the owner and her. */
  #taggable(){
    return this.store.db.prepare('SELECT DISTINCT person_id AS personId FROM actors WHERE person_id<>? AND person_id<>? ORDER BY person_id').all(OWNER,SELF_PERSON).map(row=>row.personId);
  }
  /** Operator only: the gateway's day by tag (as the operator's own request fetched it) matched to people. Null for
   * an answer that is not one. Amounts are not kept. */
  spendByPerson(view){
    this.store.check();
    const checked=spendView(view);
    return checked?spendByPerson(checked,this.#taggable(),(personId,day)=>this.#spendTag(personId,day,false),opaquePerson):null;
  }
  conversationSettings(){
    const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(CONVERSATION_SETTINGS_KEY),stored=row?JSON.parse(row.value):{};
    return{chatThinking:stored.chatThinking===true,zestMessages:validZestMessages(stored.zestMessages)?stored.zestMessages:ZEST.messages,recentTurns:stored.recentTurns!==false,unifiedRecall:stored.unifiedRecall!==false};
  }
  /** Operator only: `{chatThinking?:boolean,zestMessages?:integer,recentTurns?:boolean,unifiedRecall?:boolean}`, at
   * least one. `zestMessages`: how many lines of the person within `recentMinutes` make a private conversation lively
   * (zest.js). `recentTurns`: whether retrieval also asks by the earlier lines a context() call sends (`recent`); on
   * unless turned off, kept for one release to go back to asking by the current message alone. `unifiedRecall`: whether
   * the executor offers the memory tools `recall` and `remember` (in her wake-up and work time `recall` too) in place of
   * companion_scope; on unless turned off, kept for one release to go back to the old tools byte for byte. Applies from
   * the next run on; no pause needed (it changes no stored text). */
  setConversationSettings(input){
    closed(input,['chatThinking','zestMessages','recentTurns','unifiedRecall'],[]);
    if(input.chatThinking===undefined&&input.zestMessages===undefined&&input.recentTurns===undefined&&input.unifiedRecall===undefined)fail('VALIDATION_ERROR','chatThinking, zestMessages, recentTurns or unifiedRecall is required');
    if(input.chatThinking!==undefined&&typeof input.chatThinking!=='boolean')fail('VALIDATION_ERROR','chatThinking must be boolean');
    if(input.recentTurns!==undefined&&typeof input.recentTurns!=='boolean')fail('VALIDATION_ERROR','recentTurns must be boolean');
    if(input.unifiedRecall!==undefined&&typeof input.unifiedRecall!=='boolean')fail('VALIDATION_ERROR','unifiedRecall must be boolean');
    if(input.zestMessages!==undefined&&!validZestMessages(input.zestMessages))fail('VALIDATION_ERROR','zestMessages is out of range');
    return this.store.transaction(()=>{
      const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(CONVERSATION_SETTINGS_KEY),stored=row?JSON.parse(row.value):{};
      for(const key of ['chatThinking','zestMessages','recentTurns','unifiedRecall'])if(input[key]!==undefined)stored[key]=input[key];
      this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(CONVERSATION_SETTINGS_KEY,JSON.stringify(stored));
      return this.conversationSettings();
    });
  }
  /** Whether this private conversation is lively now and what of hers its run's note carries (zest.js). Keeps the
   * conversation's record in metadata `zest` (internal IDs of her items only). */
  #zest(e,capabilityId,streamId,personId){
    const now=this.now(),recentMs=this.recentChatMs(),{zestMessages}=this.conversationSettings();
    const counts=recentMs>0?this.store.db.prepare(`SELECT COALESCE(SUM(json_extract(body,'$.role')='user'),0) AS user,COALESCE(SUM(json_extract(body,'$.role')='assistant'),0) AS her
      FROM observations WHERE capability_id=? AND stream_id=? AND forgotten=0 AND json_extract(body,'$.at')>=?`).get(capabilityId,streamId,now-recentMs):{user:0,her:0};
    const lively=counts.her>=1&&counts.user>=zestMessages;
    const row=this.store.db.prepare('SELECT value FROM metadata WHERE key=?').get(ZEST_KEY),all=row?JSON.parse(row.value):{},own=all[e.id]||={},key=`${capabilityId}\u0000${streamId}`,epoch=this.streamEpoch(e,capabilityId,streamId);
    const before=own[key]&&own[key].epoch===epoch&&own[key].personId===personId?own[key]:null,stored=JSON.stringify(before);
    const save=record=>{ if(JSON.stringify(record)===stored)return; own[key]=record; this.store.transaction(()=>this.store.db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(ZEST_KEY,JSON.stringify(all))); };
    const none={text:'',ids:[]};
    if(!lively){ if(before?.active)save({...before,active:false}); return none; }
    const live=this.liveSelfItems(e.id,this.currentCardId(e.id),now).filter(item=>ZEST_KINDS.includes(item.kind)),pool=live.map(item=>item.id);
    const shown=(before?.shown??[]).filter(id=>pool.includes(id));
    if(before?.active&&pool.every(id=>before.pool.includes(id))){ save({...before,pool,shown}); return none; }
    const block=renderZest(live,shown);
    save({epoch,personId,active:true,pool,shown:[...shown.filter(id=>!block.ids.includes(id)),...block.ids].slice(-ZEST.kept)});
    return block;
  }
  /** Operator-only, read-only: the newest injection traces first, optionally for one person's opaque label. */
  contextTrace(input={}){
    closed(input,['person','limit'],[]);
    this.store.check();
    if(input.person!==undefined&&(typeof input.person!=='string'||!/^p-[0-9a-f]{6}$/.test(input.person)))fail('VALIDATION_ERROR','person must be an opaque person label');
    const limit=integer(input.limit===undefined?50:input.limit,1,TRACE_LIMIT);
    return{
      capacity:TRACE_LIMIT,
      recorded:this.traceSeq,
      traces:this.traces.filter(trace=>input.person===undefined||trace.person===input.person).slice(-limit).reverse()
    };
  }
  health(){
    this.store.check();
    const counts=Object.fromEntries(this.store.db.prepare('SELECT status,COUNT(*) AS count FROM inbox GROUP BY status').all().map(r=>[r.status,r.count])),
    e=this.entity(DEFAULT_ENTITY_ID);
    return{
      revision:this.store.get('revision'),
      personaRevision:e.persona_revision,
      entityId:e.id,
      memoryEpoch:e.memory_epoch,
      pending:counts.pending??0,
      accepted:counts.accepted??0,
      rejected:counts.rejected??0,
      world:this.worldStatus()
    };
  }
  /** What the console overview shows, read on its own: the persona, counts per memory collection (counted, never
   * loaded), the bindings and the conversation capabilities. snapshot() reads every row and is for the admin dump only. */
  overviewState(){
    this.store.check();
    const e=this.entity(DEFAULT_ENTITY_ID),
    counts=Object.fromEntries(this.store.db.prepare('SELECT collection,COUNT(*) AS count FROM memory_items WHERE entity_id=? GROUP BY collection').all(e.id).map(r=>[r.collection,r.count]));
    return{
      persona:JSON.parse(e.persona),
      personaRevision:e.persona_revision,
      counts:Object.fromEntries(['facts','notes','experiences','appraisals'].map(k=>[k,counts[k]??0])),
      capabilities:this.store.db.prepare('SELECT id,policy FROM capabilities ORDER BY id').all(),
      streams:this.store.db.prepare('SELECT capability_id AS capabilityId,stream_id AS streamId,person_id AS personId,audience,entity_id AS entityId FROM streams ORDER BY capability_id,stream_id').all()
    };
  }
  snapshot(){
    this.store.check();
    const e=this.entity(DEFAULT_ENTITY_ID),
    items=this.store.db.prepare('SELECT * FROM memory_items WHERE entity_id=? ORDER BY revision,id').all(e.id).map(r=>this.store.memory(r));
    return{
      ...this.store.get('state'),
      persona:JSON.parse(e.persona),
      personaRevision:e.persona_revision,
      memoryEpoch:e.memory_epoch,
      entityId:e.id,
      entities:this.listEntities(),
      revision:this.store.get('revision'),
      ...Object.fromEntries(['facts','notes','experiences','appraisals'].map(k=>[k,items.filter(i=>i.type===k)])),
      relationships:Object.fromEntries(this.store.db.prepare('SELECT person_id,body FROM relationships WHERE entity_id=?').all(e.id).map(r=>[r.person_id,JSON.parse(r.body)])),
      capabilities:this.store.db.prepare('SELECT * FROM capabilities ORDER BY id').all(),
      actors:this.store.db.prepare('SELECT capability_id AS capabilityId,actor_id AS externalActorId,person_id AS personId FROM actors ORDER BY capability_id,actor_id').all(),
      streams:this.store.db.prepare('SELECT capability_id AS capabilityId,stream_id AS streamId,person_id AS personId,audience,entity_id AS entityId FROM streams ORDER BY capability_id,stream_id').all(),
      observations:this.store.db.prepare('SELECT * FROM observations ORDER BY rowid').all().map(r=>({
        id:r.id,capabilityId:r.capability_id,entityId:r.entity_id,...JSON.parse(r.body),...(r.forgotten?{
          forgotten:true
        }
        :{})
      })),
      receipts:this.store.db.prepare('SELECT capability_id,receipt FROM inbox ORDER BY seq').all().map(r=>({
        capabilityId:r.capability_id,...JSON.parse(r.receipt)
      })),
      audit:this.store.db.prepare('SELECT body FROM audit ORDER BY seq').all().map(r=>JSON.parse(r.body))
    };
  }
  close(){
    this.store.close();
  }
}
// A card field that breaks a rule names the field and the rule (never its content), so the console can say which.
function cardText(value,limit,field,empty=false){
  if(typeof value!=='string')fail('VALIDATION_ERROR','Invalid card field',400,{field,rule:'invalid'});
  if(value.length>limit)fail('VALIDATION_ERROR','Invalid card field',400,{field,rule:'maxChars',limit});
  if(!empty&&!value.trim())fail('VALIDATION_ERROR','Invalid card field',400,{field,rule:'required'});
  if(/[\u0000-\u001f\u007f]/u.test(value))fail('VALIDATION_ERROR','Invalid card field',400,{field,rule:'invalid'});
  return value.trim();
}
function cardTitle(value){
  return cardText(value,CARD_TITLE_CHARS,'title');
}
function cardTags(value){
  if(!Array.isArray(value))fail('VALIDATION_ERROR','Invalid card tags',400,{field:'tags',rule:'invalid'});
  if(value.length>CARD_TAGS)fail('VALIDATION_ERROR','Invalid card tags',400,{field:'tags',rule:'maxItems',limit:CARD_TAGS});
  return value.map(tag=>cardText(tag,CARD_TAG_CHARS,'tag'));
}
function cardSummary(value){
  return cardText(value,CARD_SUMMARY_CHARS,'summary',true);
}
function validated(fn){
  try{
    return fn();
  }
  catch(error){
    if(error.code)throw error;
    fail('VALIDATION_ERROR','Invalid bounded persona or payload',400,error.detail);
  }
}
