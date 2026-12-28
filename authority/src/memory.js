import { randomUUID } from 'node:crypto';
import { SELF_PERSON, GROUP_PREFIX, capability, closed, contextScope, enumeration, fail, groupScope, identifier, integer, jsonValue, text } from './identity.js';
import { DEFAULT_ENTITY_ID } from './store.js';
import { normalizePersona } from './persona.js';
import { tokenize, uniqueTokens, valueFrom } from './util.js';
import { memoryContent, heardMark, progressMark, outsideMark, opaquePerson, originView, opaqueMember, CONTINUATION_ITEMS, DIGEST_LABEL, GROUP_DIGEST_LABEL, RECENT_WEIGHTS, RECENT_ONLY_STANDING, FADED_WEIGHT, beijingDated } from './context.js';
import { PRIVATE_TEXT } from './policies.js';
import { CARD_BOUND_SQL, DEFAULT_CARD_ID, feelingFor } from './cards.js';
import { OPEN_INTENT_SQL, TIMED_SQL, intentState } from './intents.js';
import { OWN_ORIGIN, SELF_ITEM_KINDS, SELF_ITEM_KINDS_SQL, SELF_RECORD_KINDS, SELF_RECORD_KINDS_SQL, THOUGHT_KINDS, THOUGHT_KINDS_SQL, freshAt, selfItemState } from './self-items.js';
import { indexDiary, recordContent } from './self-records.js';
import { SEMANTIC, EMBEDDED_COLLECTIONS_SQL, decodeVector, dot, embedText, encodeVector, fuse, queryVector } from './semantic.js';
import { channel } from '../../capabilities/channels/index.js';

const DAY=86400000;
/** Closed cleanup jobs whose confirmations stay listed for the operator. */
const CLEANUP_KEPT=20;
/** The parties of a cleanup job that are processes of a channel (each asks with that channel's credential). */
const CLEANUP_CHANNEL_PARTIES=['bridge','executor'];
/** A machine digest as a memory tool returns it: its ID, the label, the summary (cut to `chars`), her feeling and
 * the Beijing day the dialogue ended. Nothing else of the body (stream, observation IDs, account numbers).
 * `cardId`: the persona card now current; a feeling written under another card is left out (cards.js). */
const digestItem=(memory,chars,cardId,you=null)=>({
  id:memory.id,kind:'digest',label:memory.scope?.kind==='group'?GROUP_DIGEST_LABEL:DIGEST_LABEL,summary:String(memory.summary??'').slice(0,chars),
  ...(feelingFor(memory,cardId)?{feeling:memory.feeling}:{}),...beijingDated(memory.toAt),
  // A group digest read in a member's private conversation: which member label in it is that person.
  ...(you?{you}:{})
});
/** What her memory tools give of one of her own records (self-records.js), her thoughts (self-items.js) or her private
 * diaries, in her own conversation only: its kind, what it is (a label), its text and its Beijing day. What she read or
 * watched is a machine excerpt of outside content, and is labelled so; the rest is her own words (`outside`: a thought
 * all of whose material was outside content). */
const RECORD_LABELS={mood:'你自己当时的心情（你自己记的）',essay:'你自己写的随笔',activity:'你自己读过、看过的东西（标题和摘录是机器从外部内容截取的，不是你的话，也不是谁的原话）',diary:'你自己写的私密日记',wonder:'你自己好奇过的事（你自己记的）',want:'你自己想做的事（你自己记的）',view:'你自己看过、读过之后的看法（你自己记的）'};
const recordItem=(memory,chars)=>({
  id:memory.id,kind:memory.kind,label:RECORD_LABELS[memory.kind],text:recordContent(memory).slice(0,chars),...beijingDated(memory.at),
  ...(memory.kind==='activity'?{activity:['video','workshop'].includes(memory.activity)?memory.activity:'web'}:{}),
  ...(memory.kind==='want'&&memory.state==='done'?{done:true}:{}),...outsideMark(memory)
});
const diaryItem=(row,chars)=>{const body=JSON.parse(row.body);return{id:row.id,kind:'diary',label:RECORD_LABELS.diary,text:String(body.text??'').slice(0,chars),...(typeof body.day==='string'?{date:body.day}:beijingDated(row.world_at))};};
const isRecord=memory=>memory?.personId===SELF_PERSON&&(SELF_RECORD_KINDS.includes(memory.kind)||THOUGHT_KINDS.includes(memory.kind));
/** A machine digest of a group conversation (consolidation.js): bound to the group's scope key, never to a person. */
const GROUP_DIGEST="(m.kind='digest' AND json_extract(m.body,'$.scope.kind')='group')";
/** Whether the person (one `?`) is, through an account bound to them, a present member of the enabled group digest `m`
 * is of, and has been one since before the dialogue it covers began. Leaving the group, or the group being switched
 * off, ends it at once; nothing is rewritten when an account is admitted or moved to another person. */
const GROUP_MEMBER=`EXISTS (SELECT 1 FROM group_members g
  JOIN actors a ON a.capability_id=g.capability_id AND a.actor_id=g.actor_id AND a.person_id=?
  JOIN conversation_flags f ON f.capability_id=g.capability_id AND f.stream_id=g.stream_id AND f.enabled=1
  JOIN streams s ON s.capability_id=g.capability_id AND s.stream_id=g.stream_id AND s.audience='shared' AND s.person_id=m.person_id
  WHERE g.left_at IS NULL AND g.joined_at<=json_extract(m.body,'$.fromAt'))`;
/** Whether the dialogue a person's own digest `m` covers is out of the way of the conversation that asks: it ended before
 * that conversation's replay window began (first `?`), or it was said in another conversation of the same person (second
 * `?`: the stream asking), which this one does not replay. The window belongs to one conversation, so it holds back that
 * conversation's digests only. A digest that does not name its conversation is held to the time. */
const NOT_REPLAYED="(json_extract(m.body,'$.toAt')<? OR json_extract(m.body,'$.streamId')<>?)";
/** Nothing owned by the reserved person `person:self` (her own items, self-items.js) is read outside her own
 * conversation. Such a row is private and nobody else's, so the rules below leave it out already; this states it. */
const NOT_SELF=`COALESCE(m.person_id,'')<>'${SELF_PERSON}'`;
/** What of her own her clean time may read (visibility()): a thought by its origin, a mood or an essay by its mark. */
const CLEAN_SQL=` AND NOT (COALESCE(m.person_id,'')='${SELF_PERSON}' AND ((COALESCE(m.kind,'') IN (${THOUGHT_KINDS_SQL}) AND COALESCE(json_extract(m.body,'$.origin'),'')<>'${OWN_ORIGIN}') OR (COALESCE(m.kind,'') IN ('mood','essay') AND COALESCE(json_extract(m.body,'$.clean'),0)<>1)))`;
const placeholders=values=>values.map(()=>'?').join(',');
/** The tokens a retrieval asks by, each with its weight: the query's own (at most 64) weigh 1; then those of the
 * earlier lines (`recent`, oldest first; at most 64 more), newest line first, each at RECENT_WEIGHTS of its age, a
 * token already asked by keeping its higher weight. `own`: how many are the query's own. `norm`: what a full match of
 * the query's own tokens weighs (the earlier lines' weight when the query has none), so earlier lines add to a match
 * of the query and never dilute it. */
export function queryWeights(query,recent=[]){
  const weights=new Map();
  for(const token of new Set(tokenize(query)))if(weights.size<64)weights.set(token,1);
  const own=weights.size;let extra=0,added=0;
  [...recent].reverse().forEach((line,age)=>{
    for(const token of new Set(tokenize(line)))if(!weights.has(token)&&added<64){weights.set(token,RECENT_WEIGHTS[age]??0);added+=1;extra+=RECENT_WEIGHTS[age]??0;}
  });
  return{weights,own,norm:own||extra};
}
const uniqueIds=ids=>{
  if(!Array.isArray(ids)||!ids.length||ids.length>100)fail('VALIDATION_ERROR','Select 1 to 100 source IDs');
  ids.forEach(identifier);
  return[...new Set(ids)];
};
const publicEntry=entry=>({
  ...entry,evidence:entry.evidence?{
    observationId:entry.evidence.observationId
  }
  :undefined
});
/** A memory item as the memory tool's `read` returns it: what it says, whose (an opaque label), how it ranks, and when.
 * Of its evidence only the quoted words and who said them (marked when they are a voice's transcript), and only when the item is private. Nothing internal (stream,
 * observation, actor, proposal, task or source IDs; `derivedFrom`; revisions). */
const READ_FIELDS=['id','type','kind','key','value','summary','text','attribution','personId','visibility','importance','pinned','eventAt','recordedAt','dueDate','state','expiresAt','timedAt','repeat','night','quiet'];
const readItem=(entry,visibility)=>({
  ...Object.fromEntries(READ_FIELDS.filter(field=>entry[field]!==undefined).map(field=>[field,entry[field]])),
  ...(visibility!=='public'&&entry.evidence?{evidence:{quote:entry.evidence.quote,role:entry.evidence.role,...heardMark({heard:entry.evidence.transcript})}}:{}),
  ...progressMark(entry),...heardMark(entry)
});
// Operator listing only: where an item came from (which channel, whose words, which kind of proposal).
const PROPOSAL_TYPES={facts:'fact.report',experiences:'experience.remember',appraisals:'appraisal.record'};
const sourceOf=entry=>({
  channel:entry.capabilityId??null,
  role:entry.evidence?.role??null,
  proposal:entry.proposalId?PROPOSAL_TYPES[entry.type]??(entry.kind==='learning'?'learning.note':entry.kind==='intent'?'intent.note':'self.note'):null,
  // Only on what background consolidation wrote, not the conversation: a machine digest, or a fact it extracted.
  // Also on one of her own items (self-items.js), which the nightly reflection wrote.
  ...(entry.kind==='digest'?{machine:'digest'}:entry.proposalId?.startsWith('cons:')?{machine:'extracted'}:SELF_ITEM_KINDS.includes(entry.kind)&&entry.personId===SELF_PERSON&&entry.by!=='operator'?{machine:'reflection'}:{})
});
export class MemoryDomain {
  entity(id=DEFAULT_ENTITY_ID){
    identifier(id);
    this.store.check();
    const row=this.store.db.prepare('SELECT * FROM entities WHERE id=?').get(id);
    if(!row)fail('NOT_FOUND','Entity not found',404);
    return row;
  }
  getEntity({
    entityId=DEFAULT_ENTITY_ID
  }
  ={}){
    const e=this.entity(entityId);
    return{
      id:e.id,
      entityId:e.id,
      persona:JSON.parse(e.persona),
      personaRevision:e.persona_revision,
      memoryEpoch:e.memory_epoch,
      retentionDays:e.retention_days
    };
  }
  /** Per-stream forget generations, kept in the existing metadata table (no schema change). */
  streamBumps(){
    const row=this.store.db.prepare("SELECT value FROM metadata WHERE key='streamEpochs'").get();
    return row?JSON.parse(row.value):{};
  }
  /** A stream's memory epoch: the entity epoch plus that stream's own scoped-forget count. */
  streamEpoch(entity,capabilityId,streamId){
    return entity.memory_epoch+(this.streamBumps()[entity.id]?.[`${capabilityId}\u0000${streamId}`]??0);
  }
  listEntities(){
    return this.store.db.prepare('SELECT id,persona_revision AS personaRevision,memory_epoch AS memoryEpoch FROM entities ORDER BY id').all();
  }
  createEntity(input){
    closed(input,['id','persona'],['id']);
    identifier(input.id);
    jsonValue(input.persona??{});
    const persona=normalizePersona(input.persona??{});
    return this.store.transaction(()=>{
      if(this.store.db.prepare('SELECT id FROM entities WHERE id=?').get(input.id))fail('CONFLICT','Entity exists',409);
      this.store.db.prepare('INSERT INTO entities(id,persona,persona_revision) VALUES(?,?,1)').run(input.id,JSON.stringify(persona));
      this.adminAudit('entity.create',{
        entityId:input.id
      });
      return this.getEntity({
        entityId:input.id
      });
    });
  }
  /** What a conversation may read. Machine digests (kind 'digest') are, like 'inner' notes, in no search,
   * read, recall or profile. `digestsBefore` (context(), and the memory tools given `windowFromAt`) lets the person's
   * own private conversation retrieve that person's digests whose dialogue this conversation does not replay: its own
   * digests only when their dialogue ended before that time, i.e. has left the replay window; those of the same
   * person's other private conversations (another channel) whatever their time (NOT_REPLAYED). Her intents (kind 'intent') are private to their person like any person's item, and only while
   * open: a settled or lapsed one is in no conversation.
   * A shared conversation reads public material only, nothing of any person. An enabled group (the callers give
   * `digestsBefore` to a shared conversation only when it is one) also reads its own group digests whose dialogue has
   * left the window, and no other group's. A member's private conversation, given `digestsBefore`, also reads the
   * digests of the enabled groups that person is in (GROUP_MEMBER); nothing of a private conversation is ever read in
   * a group.
   * A learning note (kind 'learning', owned by nobody) is read by the learning capability and in her own conversation
   * only: no person's private conversation and no group reads one.
   * Her own items (self-items.js: `wonder`, `want`, `view`, `selfdoc`, owned by `person:self`) are read in no person's
   * conversation, no group and no learning capability (NOT_SELF); what her own conversation reads of them is below.
   * One exception, `thoughts: true`, given by engine.js `context()` for the association of a person's own private
   * conversation only: her `view`s and `wonder`s (never a `want`) by the origin Authority recorded on them (reflection.js):
   * 'own', this very person, or, marked `share`, another person this one has a valid relation with (relations.js:
   * directly, never through a third). One without an origin is mixed or unknown and is read in no person's
   * conversation. Token match and vectors go through this same filter. The memory tools of that conversation do not
   * give it.
   * Her own records (self-records.js: `mood`, `essay`, `activity`, owned by `person:self`) are read in her own
   * conversation only, and there by her memory tools only (`records: true`: search, read, recall), never by the
   * retrieval of a context (her briefing already gives her the newest). NOT_SELF keeps them out of every other.
   * Her wake-up and work time reach them by the `recall` tool (capabilities/conversation/tools.js),
   * which runs in her own conversation's scope; a person's chat runs in that person's scope
   * and never reaches them. In her clean time (`clean`, initiations.js: a scheduled time of her own, her work time) of her
   * thoughts only those of her own material (origin 'own'), of her moods and essays only those written in clean time
   * (the mark `clean`), what she read or watched as ever, and no diary (`selfReach`): nothing that rests on a person.
   * Whatever is subjective (cards.js `CARD_BOUND_SQL`) is read only under the persona card it was written under. */
  visibility(scope,policy,options={}){
    const v=this.#visibility(scope,policy,options);
    if(options.thoughts===true&&scope.audience==='private'&&policy==='conversation.v1'&&scope.personId!==SELF_PERSON){
      const related=this.relatedPeople(scope.entityId,scope.personId),origin="json_extract(m.body,'$.origin')";
      v.sql=`(${v.sql} OR (m.person_id='${SELF_PERSON}' AND m.collection='notes' AND m.kind IN ('view','wonder') AND (${origin} IN ('${OWN_ORIGIN}',?) OR (json_extract(m.body,'$.share')=1 AND ${origin} IN (${placeholders(related)})))))`;
      v.args=[...v.args,scope.personId,...related];
    }
    return{sql:`${CARD_BOUND_SQL} AND ${v.sql}`,args:[this.currentCardId(scope.entityId),...v.args]};
  }
  /** One item that this person's own private conversation may read (`visibility()`, her thoughts by origin included), as it
   * stands now, or null: gone, settled, or not theirs to see. A digest of theirs counts whether or not its dialogue is
   * still replayed. For what she points to when she wants to reach out to them (initiations.js); not a route. */
  readableBy(entityId,personId,id){
    const v=this.visibility({audience:'private',entityId,personId,streamId:''},'conversation.v1',{digestsBefore:Number.MAX_SAFE_INTEGER,thoughts:true});
    const row=this.store.db.prepare(`SELECT m.* FROM memory_items m WHERE m.id=? AND m.entity_id=? AND ${v.sql} AND m.status='active' AND m.collection IN ('notes','experiences')`).get(id,entityId,...v.args);
    return row?this.store.memory(row):null;
  }
  #visibility(scope,policy,{digestsBefore,records=false,clean=false}={}){
    if(scope.audience==='shared'){
      const open=NOT_SELF+" AND m.visibility='public' AND COALESCE(m.kind,'') NOT IN ('inner','digest')";
      if(digestsBefore!==undefined&&policy==='conversation.v1'&&scope.personId.startsWith(GROUP_PREFIX))return{
        sql:`((${open}) OR (${GROUP_DIGEST} AND m.person_id=? AND m.visibility='private' AND json_extract(m.body,'$.toAt')<?))`,
        args:[scope.personId,digestsBefore]
      };
      return{
        sql:open,
        args:[]
      };
    }
    if(policy==='learning.v1')return{
      sql:NOT_SELF+" AND COALESCE(m.kind,'') NOT IN ('inner','digest') AND m.collection='notes' AND m.kind='learning'",
      args:[]
    };
    // Her own conversation (the private wake-up) is bound to the reserved person, who is nobody: it reads what is
    // hers, learning notes, and public material that belongs to no person. Public material of a person is left out
    // as well, so nothing of anybody (not even an opaque label) is in a wake-up.
    // Of her own items (self-items.js) a `view` is retrieved: it is something she went through herself. A `wonder` and a
    // `want` are in her briefing, so only her memory tools (`records`) find them, as they do her records (moods,
    // essays, what she read or watched). `selfdoc` reaches her through her briefing alone.
    if(scope.personId===SELF_PERSON)return{
      sql:"COALESCE(m.kind,'') NOT IN ('inner','digest','intent','selfdoc'"+(records?'':",'wonder','want',"+SELF_RECORD_KINDS_SQL)+")"+(clean?CLEAN_SQL:'')+" AND ((m.visibility='public' AND m.person_id IS NULL) OR m.person_id=? OR (m.collection='notes' AND m.kind='learning' AND m.person_id IS NULL))",
      args:[SELF_PERSON]
    };
    if(digestsBefore!==undefined&&scope.audience==='private'&&policy==='conversation.v1'){
      // Without the group tables (a migration list of a test or a drill) there is no group and no such clause.
      const member=this.store.groups?` OR (${GROUP_DIGEST} AND m.visibility='private' AND ${GROUP_MEMBER})`:'',own=this.store.groups?[scope.personId]:[];
      return{
        sql:`${NOT_SELF} AND COALESCE(m.kind,'')<>'inner' AND (COALESCE(m.kind,'')<>'digest' OR (m.person_id=? AND m.visibility='private' AND ${NOT_REPLAYED})${member}) AND (m.visibility='public' OR m.person_id=?${member}) AND `+OPEN_INTENT_SQL,
        args:[scope.personId,digestsBefore,scope.streamId,...own,scope.personId,...own,this.now()]
      };
    }
    return{
      sql:NOT_SELF+" AND COALESCE(m.kind,'') NOT IN ('inner','digest') AND (m.visibility='public' OR m.person_id=?) AND "+OPEN_INTENT_SQL,
      args:[scope.personId,this.now()]
    };
  }
  /** How long ago an entry was last made sure of, for its decay: since it was written (an update writes a new entry), said
   * again (its newest source message), or for one of her own thoughts refreshed or used (self-items.js freshAt). Written
   * is world time, the others real time, which runs on while the world is paused: the shorter of the two. */
  #age(row,body,now){
    const said=this.store.db.prepare("SELECT MAX(json_extract(o.body,'$.at')) AS at FROM memory_sources s JOIN observations o ON o.id=s.observation_id WHERE s.memory_id=?").get(row.id).at??0;
    return Math.max(0,Math.min(now-row.created_world_at,this.now()-Math.max(said,freshAt(body))));
  }
  /** `exclude`: memory IDs that are never candidates (already in front of the model).
   * `digestsBefore`: see visibility(). Each entry carries `hits`, the number of query tokens it matched.
   * `semantic`: the query's vector (semantic.js `queryVector`), given only while the operator's switch is on and the
   * vector came in time: the token match's ranking and the items nearest in meaning (SEMANTIC.semanticLimit at most, at
   * least SEMANTIC.minSimilarity, under the same filter: visibility, status, collections, `exclude`) are
   * merged by reciprocal rank fusion. Without it, the token match alone, as before. */
  candidates(scope,policy,query,limit,{ exclude = [], digestsBefore, records = false, recent = [], semantic, thoughts = false, clean = false } = {}){
    const e=this.entity(scope.entityId),
    // Her thoughts only when something calls them up: asked by nothing, the newest items fill the room instead.
    v=this.visibility(scope,policy,{digestsBefore,records,clean,thoughts:thoughts&&Boolean(query.trim()||recent.some(line=>line.trim()))}),
    {weights,own,norm}=queryWeights(query,recent),
    tokens=[...weights.keys()],
    now=this.worldStatus().worldNow;
    const vector=this.store.vectors?queryVector(semantic):undefined;
    if(!vector&&(query.trim()||recent.some(line=>line.trim()))&&!tokens.length)return[];
    const args = [scope.entityId, ...v.args, ...exclude];
    const filter = `m.entity_id=? AND ${v.sql} AND m.status='active'
      AND m.collection IN ('facts','notes','experiences')
      ${exclude.length ? `AND m.id NOT IN (${placeholders(exclude)})` : ''}`;
    let rows;
    // `hits`: how many of the asked tokens an entry holds; `weight`: what they weigh together (queryWeights); `direct`:
    // how many of them are the query's own.
    if(vector&&(query.trim()||recent.some(line=>line.trim()))&&!tokens.length)rows=[];
    else if(tokens.length)rows=this.store.db.prepare(`WITH q(token,w) AS (VALUES ${tokens.map(()=>'(?,?)').join(',')}) SELECT m.*,COUNT(t.token) AS hits,SUM(q.w) AS weight,SUM(q.w>=1) AS direct FROM memory_items m JOIN memory_tokens t ON t.memory_id=m.id AND t.entity_id=m.entity_id JOIN q ON q.token=t.token WHERE ${filter} GROUP BY m.id ORDER BY weight DESC,m.pinned DESC,m.revision DESC LIMIT ?`).all(...tokens.flatMap(token=>[token,weights.get(token)]),...args,Math.min(128,limit*4));
    else rows=this.store.db.prepare(`SELECT m.*,0 AS hits FROM memory_items m WHERE ${filter} ORDER BY m.pinned DESC,m.revision DESC LIMIT ?`).all(...args,Math.min(128,limit*4));
    // An entry that only the earlier lines match, while the query has words of its own, keeps a share of its standing
    // (importance and freshness): otherwise a fresh item that shares one word of an earlier line would rank above one
    // the current message names.
    const ranked=rows.map(row=>({row,body:JSON.parse(row.body)})).map(({row,body})=>({
      row,score:((tokens.length?row.weight/norm:1)+(row.pinned?2:0)+(own&&!row.direct?RECENT_ONLY_STANDING:1)*row.importance*Math.pow(0.5,this.#age(row,body,now)/(e.retention_days*DAY)))*(body.faded?FADED_WEIGHT:1)
    })).sort((a,b)=>b.score-a.score||b.row.revision-a.row.revision).slice(0,limit);
    const toEntry=row=>{
      const entry = { ...this.store.memory(row), hits: row.hits };
      return row.visibility==='public'?publicEntry(entry):entry;
    };
    if(!vector)return ranked.map(({row})=>toEntry(row));
    // The semantic channel: every row the filter lets through that has a vector of this model made from its current
    // revision, by similarity to the query (a faded one at the same share as above); then both channels fused (semantic.js `fuse`).
    const near=this.store.db.prepare(`SELECT m.id,v.vector,json_extract(m.body,'$.faded') AS faded FROM memory_items m JOIN memory_vectors v ON v.memory_id=m.id AND v.model=? AND v.item_revision=m.revision WHERE ${filter}`).all(vector.model,...args)
      .map(row=>({id:row.id,similarity:dot(vector.vector,decodeVector(row.vector)),share:row.faded?FADED_WEIGHT:1}))
      .filter(row=>row.similarity>=SEMANTIC.minSimilarity)
      .sort((a,b)=>b.similarity*b.share-a.similarity*a.share||(a.id<b.id?-1:1)).slice(0,SEMANTIC.semanticLimit);
    const byId=new Map(ranked.map(({row})=>[row.id,row])),missing=near.map(row=>row.id).filter(id=>!byId.has(id));
    if(missing.length)for(const row of this.store.db.prepare(`SELECT m.*,0 AS hits FROM memory_items m WHERE m.id IN (${placeholders(missing)})`).all(...missing))byId.set(row.id,row);
    return fuse([ranked.map(({row})=>row.id),near.map(row=>row.id)]).slice(0,limit).map(id=>toEntry(byId.get(id)));
  }
  /** Internal, for the background pass (server.js): up to `limit` active items retrieval reads that have no vector of
   * `model` made from their current revision, newest first, each `{id, revision, text}` (semantic.js `embedText`).
   * Vectors of items that are no longer active go first (superseded: retrieval never reads them). None while
   * the world is paused (forgetting happens then). */
  semanticPending(model,limit){
    text(model,128);
    integer(limit,1,SEMANTIC.batch);
    if(!this.store.vectors||this.worldStatus().paused)return[];
    this.store.db.prepare("DELETE FROM memory_vectors WHERE memory_id IN (SELECT id FROM memory_items WHERE status<>'active')").run();
    return this.store.db.prepare(`SELECT m.id,m.revision,m.body FROM memory_items m LEFT JOIN memory_vectors v ON v.memory_id=m.id
      WHERE m.status='active' AND m.collection IN ${EMBEDDED_COLLECTIONS_SQL} AND (v.memory_id IS NULL OR v.model<>? OR v.item_revision<>m.revision)
      ORDER BY m.revision DESC LIMIT ?`).all(model,limit).map(row=>({id:row.id,revision:row.revision,text:embedText(memoryContent(JSON.parse(row.body)))}));
  }
  /** Internal, for the background pass: stores the vectors the model made for what semanticPending() handed out. One
   * whose item is gone, inactive or at another revision by now is dropped (it is handed out again if still wanted).
   * `{model, items: [{id, revision, vector: number[]}]}` -> `{stored}`. */
  semanticStore(input){
    if(!this.store.vectors)return{stored:0};
    text(input?.model,128);
    if(!Array.isArray(input.items)||input.items.length>SEMANTIC.batch)fail('VALIDATION_ERROR','items must be a bounded list');
    const dim=input.items[0]?.vector?.length;
    for(const item of input.items){
      identifier(item.id);integer(item.revision);
      if(!Array.isArray(item.vector)||!item.vector.length||item.vector.length>4096||item.vector.length!==dim||item.vector.some(value=>!Number.isFinite(value)))fail('VALIDATION_ERROR','Invalid vector');
    }
    return this.store.transaction(()=>{
      let stored=0;
      for(const item of input.items){
        if(!this.store.db.prepare("SELECT 1 FROM memory_items WHERE id=? AND revision=? AND status='active'").get(item.id,item.revision))continue;
        this.store.db.prepare('INSERT INTO memory_vectors(memory_id,model,item_revision,vector,embedded_at) VALUES(?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET model=excluded.model,item_revision=excluded.item_revision,vector=excluded.vector,embedded_at=excluded.embedded_at')
          .run(item.id,input.model,item.revision,encodeVector(item.vector),this.now());
        stored+=1;
      }
      return{stored};
    });
  }
  /** The continuation of a private conversation: the newest digests (at most CONTINUATION_ITEMS) of the
   * person it is with whose dialogue it does not replay: its own that ended before `before` (the start of the replay
   * window), and those of the same person's other private conversations whatever their time (NOT_REPLAYED), newest
   * first, minus the ones in `exclude`. Nobody else's conversation, and no shared one, gets any. An enabled group
   * (the caller gives `before` to a shared conversation only when it is one) gets its own newest group digests the
   * same way; a member's private conversation gets group digests by retrieval only, never here. */
  continuationEntries(scope,policy,before,exclude=[]){
    const group=scope.audience==='shared'&&scope.personId.startsWith(GROUP_PREFIX);
    if(before===undefined||(scope.audience!=='private'&&!group)||policy!=='conversation.v1')return[];
    const e=this.entity(scope.entityId);
    return this.store.db.prepare(`SELECT m.* FROM memory_items m WHERE m.entity_id=? AND m.kind='digest' AND m.collection='experiences'
      AND COALESCE(json_extract(m.body,'$.scope.kind'),'person')=?
      AND m.status='active' AND m.visibility='private' AND m.person_id=? AND ${NOT_REPLAYED}
      ORDER BY json_extract(m.body,'$.toAt') DESC,m.revision DESC LIMIT ?`).all(e.id,group?'group':'person',scope.personId,before,scope.streamId,CONTINUATION_ITEMS)
      .filter(row=>!exclude.includes(row.id)).map(row=>this.store.memory(row));
  }
  /** The facts of the person this private conversation is with, for their standing profile: pinned
   * first, then by importance, newest first. The order never depends on a query or on the time. */
  profileEntries(scope,policy){
    if(scope.audience!=='private'||policy!=='conversation.v1')return[];
    const v=this.visibility(scope,policy);
    return this.store.db.prepare(`SELECT m.* FROM memory_items m WHERE m.entity_id=? AND ${v.sql} AND m.status='active'
      AND m.collection='facts' AND m.person_id=?
      ORDER BY m.pinned DESC,m.importance DESC,m.revision DESC,m.id LIMIT 64`).all(scope.entityId,...v.args,scope.personId).map(row=>{
      const entry=this.store.memory(row);
      return row.visibility==='public'?publicEntry(entry):entry;
    });
  }
  /** The memory tools' `windowFromAt` (when the oldest run the executor replays began): in the person's own private
   * conversation.v1 chat, their digests of dialogue that ended before it (capped at now), and those of their other
   * private conversations whatever their time, may be returned; otherwise, or without it, none. It does not change the window Authority keeps for consolidation (context() reports that).
   * An enabled group is treated the same way for its own group digests (no tool is offered in a group run yet, but
   * these endpoints answer the channel's credential all the same). */
  toolDigestsBefore(scope,policy,windowFromAt,capabilityId){
    if(windowFromAt===undefined)return undefined;
    integer(windowFromAt);
    return policy==='conversation.v1'&&(scope.audience==='private'||groupScope(this.store,capabilityId,scope.streamId))?Math.min(windowFromAt,this.now()):undefined;
  }
  /** What her memory tools reach of her own records in her own conversation (`self`): all of them and her private
   * diaries (`diaries`) in a wake-up; in her clean time (`clean`, initiations.js `cleanOut`) only those visibility() lets
   * through for it, and no diary. Elsewhere nothing of them. */
  selfReach(scope,capabilityId,streamId){
    if(scope.personId!==SELF_PERSON)return{self:false,records:false,diaries:false,clean:false};
    const clean=this.cleanOut?.(capabilityId,streamId)===true;
    return{self:true,records:true,diaries:!clean,clean};
  }
  /** For a group digest read in a private conversation: the member label, in that digest's group, of the person the
   * conversation is with (their account that is there now), or null. */
  memberLabel(scope,memory){
    if(!this.store.groups||scope.audience!=='private'||memory?.kind!=='digest'||memory.scope?.kind!=='group')return null;
    const row=this.store.db.prepare('SELECT g.actor_id AS actorId FROM group_members g JOIN actors a ON a.capability_id=g.capability_id AND a.actor_id=g.actor_id WHERE g.capability_id=? AND g.stream_id=? AND a.person_id=? AND g.left_at IS NULL ORDER BY g.joined_at,g.actor_id LIMIT 1').get(memory.capabilityId,memory.streamId,scope.personId);
    return row?opaqueMember(memory.capabilityId,memory.streamId,row.actorId):null;
  }
  /** Her private diaries of the current persona card (cards.js), for her memory tools in her own conversation only:
   * `get(id)`, and `between(fromAt,toAt,limit)` by when each was written, newest first. */
  #privateDiaries(entityId){
    const where="entity_id=? AND kind='private' AND COALESCE(json_extract(body,'$.cardId'),?)=?",args=[entityId,DEFAULT_CARD_ID,this.currentCardId(entityId)];
    return{
      get:id=>this.store.db.prepare(`SELECT id,world_at,body FROM diaries WHERE id=? AND ${where}`).get(id,...args),
      between:(fromAt,toAt,limit)=>limit?this.store.db.prepare(`SELECT id,world_at,body FROM diaries WHERE ${where} AND COALESCE(json_extract(body,'$.at'),world_at) BETWEEN ? AND ? ORDER BY COALESCE(json_extract(body,'$.at'),world_at) DESC,revision DESC LIMIT ?`).all(...args,fromAt,toAt,limit):[],
    };
  }
  /** Her private diaries of the current card matching a query (diary_tokens, self-records.js), as candidates rows
   * `{kind:'diary', hits, diary}`; none without the table. */
  #diaryHits(entityId,query,limit){
    const tokens=[...new Set(tokenize(query))].slice(0,64);
    if(!this.store.diaryTokens||!tokens.length)return[];
    return this.store.db.prepare(`SELECT d.id,d.world_at,d.body,COUNT(t.token) AS hits FROM diaries d JOIN diary_tokens t ON t.diary_id=d.id AND t.entity_id=d.entity_id WHERE d.entity_id=? AND d.kind='private' AND COALESCE(json_extract(d.body,'$.cardId'),?)=? AND t.token IN (${placeholders(tokens)}) GROUP BY d.id ORDER BY hits DESC,d.revision DESC LIMIT ?`)
      .all(entityId,DEFAULT_CARD_ID,this.currentCardId(entityId),...tokens,limit).map(row=>({id:row.id,kind:'diary',hits:row.hits,diary:row}));
  }
  /** What her memory tools gave back in her own conversation is told to the wake-up or work time out there
   * (initiations.js `recalledInRun`), as what its briefing showed her: by IDs, and whether any of it was made from
   * outside content (what she read or watched; a mood or an essay written after a read; a thought of a page or a video). */
  #recalled(capabilityId,streamId,scope,value){
    if(scope.personId!==SELF_PERSON||typeof this.recalledInRun!=='function')return value;
    const ids=[...(Array.isArray(value?.items)?value.items:[]),...(value?.item?[value.item]:[])].map(item=>item?.id).filter(id=>typeof id==='string');
    if(!ids.length)return value;
    const outside=this.store.db.prepare(`SELECT 1 FROM memory_items WHERE entity_id=? AND person_id=? AND id IN (${placeholders(ids)}) AND (kind='activity' OR (kind IN ('mood','essay') AND json_extract(body,'$.afterRead')=1) OR (kind IN (${THOUGHT_KINDS_SQL}) AND (json_extract(body,'$.taint')=1 OR json_extract(body,'$.sourceType') IN ('web','video','workshop')))) LIMIT 1`).get(scope.entityId,SELF_PERSON,...ids)!==undefined;
    this.recalledInRun(capabilityId,streamId,ids,outside);
    return value;
  }
  /** `options.semantic`: the query's vector, from the server while semantic recall is on (candidates()). */
  memorySearch(capabilityId,input,{semantic}={}){
    closed(input,['streamId','query','limit','budgetChars','windowFromAt'],['streamId','query']);
    const scope=contextScope(this.store,capabilityId,input.streamId);
    return this.#recalled(capabilityId,input.streamId,scope,this.#memorySearch(capabilityId,input,semantic));
  }
  #memorySearch(capabilityId,input,semantic){
    const policy=capability(this.store,capabilityId).policy,
    scope=contextScope(this.store,capabilityId,input.streamId),
    e=this.entity(scope.entityId);
    text(input.query,2000,true);
    const limit=integer(input.limit??8,1,32),
    budget=integer(input.budgetChars??2400,0,16000),
    {records,diaries,clean}=this.selfReach(scope,capabilityId,input.streamId),
    found=this.candidates(scope,policy,input.query,limit,{ records, clean, digestsBefore: this.toolDigestsBefore(scope,policy,input.windowFromAt,capabilityId), ...(semantic?{semantic}:{}) }),
    // In her own conversation her private diaries of the current card are found too, by their tokens; merged by how
    // many query tokens each matched (the rest of the order kept).
    rows=diaries?[...found,...this.#diaryHits(scope.entityId,input.query,limit)].map((row,index)=>({row,index})).sort((a,b)=>b.row.hits-a.row.hits||a.index-b.index).slice(0,limit).map(({row})=>row):found;
    let remaining=budget;
    const items=[];
    for(const row of rows){
      if(row.kind==='diary'||isRecord(row)){
        const item=row.kind==='diary'?diaryItem(row.diary,Math.min(remaining,1000)):recordItem(row,Math.min(remaining,1000));
        if(!item.text)continue;
        items.push(item);
        remaining-=item.text.length;
        continue;
      }
      if(row.kind==='digest'){
        const item=digestItem(row,Math.min(remaining,1000),this.currentCardId(scope.entityId),this.memberLabel(scope,row));
        if(!item.summary)continue;
        items.push(item);
        remaining-=item.summary.length;
        continue;
      }
      const content=memoryContent(row),
      excerpt=content.slice(0,Math.min(remaining,1000));
      if(!excerpt)continue;
      items.push({
        id:row.id,type:row.type,excerpt,importance:row.importance,pinned:row.pinned,revision:row.revision,...heardMark(row)
      });
      remaining-=excerpt.length;
    }
    return{
      entityId:e.id,
      memoryEpoch:this.streamEpoch(e,capabilityId,scope.streamId),
      items,
      text:items.map(i=>JSON.stringify(i.kind==='digest'?{
        id:i.id,label:i.label,text:i.summary,...(i.feeling?{feeling:i.feeling}:{}),...(i.date?{date:i.date}:{}),...(i.you?{you:i.you}:{})
      }:i.label?{
        id:i.id,label:i.label,text:i.text,...(i.date?{date:i.date}:{})
      }:{
        id:i.id,text:i.excerpt,...(i.heard?{heard:i.heard}:{})
      })).join('\n').slice(0,budget),
      world:this.worldStatus()
    };
  }
  memoryRead(capabilityId,input){
    closed(input,['streamId','id','windowFromAt'],['streamId','id']);
    identifier(input.id);
    const scope=contextScope(this.store,capabilityId,input.streamId);
    return this.#recalled(capabilityId,input.streamId,scope,this.#memoryRead(capabilityId,input));
  }
  #memoryRead(capabilityId,input){
    const policy=capability(this.store,capabilityId).policy,
    scope=contextScope(this.store,capabilityId,input.streamId),
    e=this.entity(scope.entityId),
    {records,diaries,clean}=this.selfReach(scope,capabilityId,input.streamId),
    v=this.visibility(scope,policy,{digestsBefore:this.toolDigestsBefore(scope,policy,input.windowFromAt,capabilityId),records,clean});
    const row=this.store.db.prepare(`SELECT m.* FROM memory_items m WHERE m.id=? AND m.entity_id=? AND ${v.sql} AND m.status='active' AND m.collection IN ('facts','notes','experiences')`).get(input.id,e.id,...v.args);
    const memory = row ? this.store.memory(row) : null;
    // Her own records, and (her own conversation only) one of her private diaries of the current card.
    if(isRecord(memory))return{entityId:e.id,memoryEpoch:this.streamEpoch(e,capabilityId,scope.streamId),item:recordItem(memory,2000)};
    const diary=!row&&diaries?this.#privateDiaries(e.id).get(input.id):null;
    if(diary)return{entityId:e.id,memoryEpoch:this.streamEpoch(e,capabilityId,scope.streamId),item:diaryItem(diary,2000)};
    // A digest is read as its safe fields only.
    if(memory?.kind==='digest')return{entityId:e.id,memoryEpoch:this.streamEpoch(e,capabilityId,scope.streamId),item:digestItem(memory,1000,this.currentCardId(e.id),this.memberLabel(scope,memory))};
    // Model-facing read: the person is an opaque label, never a raw person ID.
    const item = memory ? { ...memory, ...(memory.personId ? { personId: opaquePerson(memory.personId) } : {}) } : null;
    return{
      entityId:e.id,
      memoryEpoch:this.streamEpoch(e,capabilityId,scope.streamId),
      item: item && readItem(item, row.visibility)
    };
  }
  /** Operator listing, newest revision first. `beforeRevision` pages back (`more` says whether older
   * items remain); `person` keeps one owner: an opaque person label, or 'none' for items nobody owns.
   * Diaries belong to no person and are only listed without that filter. */
  listMemory(input={}){
    closed(input,['entityId','limit','beforeRevision','person'],[]);
    const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),
    limit=integer(input.limit??50,1,100),
    before=integer(input.beforeRevision??Number.MAX_SAFE_INTEGER);
    if(input.person!==undefined&&(typeof input.person!=='string'||!/^(p-[0-9a-f]{6}|none)$/.test(input.person)))fail('VALIDATION_ERROR','person must be an opaque person label or none');
    // A person's portrait (portrait.js) and relations (relations.js) are shown on the people page, not here; nor are her own records
    // (self-records.js), which are on the pages of her private time.
    const notRecord=`NOT (COALESCE(person_id,'')='${SELF_PERSON}' AND collection='notes' AND COALESCE(kind,'') IN (${SELF_RECORD_KINDS_SQL}))`;
    const owners=this.store.db.prepare(`SELECT person_id AS personId,COUNT(*) AS items FROM memory_items WHERE entity_id=? AND collection NOT IN ('portrait','relations') AND ${notRecord} GROUP BY person_id`).all(e.id),
    wanted=owners.filter(o=>o.personId!==null&&opaquePerson(o.personId)===input.person).map(o=>o.personId),
    scope=input.person===undefined?'':input.person==='none'?' AND person_id IS NULL':wanted.length?` AND person_id IN (${placeholders(wanted)})`:' AND 0';
    const found=this.store.db.prepare(`SELECT * FROM memory_items WHERE entity_id=? AND collection NOT IN ('portrait','relations') AND ${notRecord} AND revision<?${scope} ORDER BY revision DESC,id LIMIT ?`).all(e.id,before,...wanted,limit+1),
    rows=found.slice(0,limit);
    const entries=rows.map(r=>{
      const entry=this.store.memory(r);
      return{
        ...entry,
        // An intent as it is now: an open one past its time shows as expired.
        ...(r.kind==='intent'?{state:intentState(entry,this.now())}:{}),
        // One of her own items as it is now (self-items.js).
        ...(r.person_id===SELF_PERSON&&SELF_ITEM_KINDS.includes(r.kind)?{state:selfItemState(entry),origin:undefined,...originView(entry)}:{}),
        // For display: the same opaque label the people listing uses, never an account number.
        personLabel:r.person_id?opaquePerson(r.person_id):null,personIsOwner:r.person_id==='person:owner',
        // Owned by the reserved person, who is nobody: it is her own.
        ...(r.person_id===SELF_PERSON?{personIsSelf:true}:{}),source:sourceOf(entry)
      };
    });
    // A diary of the two-diary format (body.v 2) is shown with the persona card it was written under; an open one
    // with whose it is (the opaque label the people listing uses, never the person ID, which may hold an account).
    const cardTitles=Object.fromEntries(this.listPersonaCards({entityId:e.id}).cards.map(card=>[card.id,card.title]));
    const diaries=input.person!==undefined?[]:this.store.db.prepare('SELECT * FROM diaries WHERE entity_id=? AND revision<? ORDER BY revision DESC LIMIT ?').all(e.id,before,limit).map(r=>{
      const {personId,...body}=JSON.parse(r.body),cardId=body.cardId??DEFAULT_CARD_ID;
      return{
        id:r.id,type:'diary',kind:r.kind,status:r.status,revision:r.revision,entityId:e.id,...body,...(body.v===2?{cardId,cardTitle:cardTitles[cardId]??null}:{}),
        ...(typeof personId==='string'?{personLabel:opaquePerson(personId),personIsOwner:personId==='person:owner'}:{})
      };
    });
    return{
      entityId:e.id,
      memoryEpoch:e.memory_epoch,
      items:entries,
      diaries,
      more:found.length>limit,
      // Who owns items at all (for a filter), with item counts.
      people:owners.filter(o=>o.personId!==null).map(o=>({label:opaquePerson(o.personId),owner:o.personId==='person:owner',items:o.items})).sort((a,b)=>b.owner-a.owner||(a.label<b.label?-1:1)),
      unowned:owners.find(o=>o.personId===null)?.items??0
    };
  }
  setMemoryRetention(input) {
    closed(input, ['entityId', 'id', 'importance', 'pinned', 'eventAt'], ['entityId', 'id']);
    identifier(input.id);
    if (input.importance !== undefined && (!Number.isFinite(input.importance) || input.importance < 0 || input.importance > 1)) fail('VALIDATION_ERROR', 'Importance must be in 0..1');
    if (input.pinned !== undefined && typeof input.pinned !== 'boolean') fail('VALIDATION_ERROR', 'pinned must be boolean');
    if (input.eventAt !== undefined && input.eventAt !== null) integer(input.eventAt);
    return this.store.transaction(() => {
      this.entity(input.entityId);
      const row = this.store.db.prepare('SELECT * FROM memory_items WHERE entity_id=? AND id=?').get(input.entityId, input.id);
      if (!row) fail('NOT_FOUND', 'Memory not found', 404);
      const body = JSON.parse(row.body);
      if (Object.hasOwn(input, 'eventAt')) body.eventAt = input.eventAt;
      const importance = input.importance ?? row.importance, pinned = input.pinned === undefined ? row.pinned : Number(input.pinned);
      this.store.db.prepare('UPDATE memory_items SET importance=?,pinned=?,revision=?,body=? WHERE id=?')
        .run(importance, pinned, this.store.nextRevision(), JSON.stringify(body), row.id);
      this.store.audit({ type: 'memory.retention', entityId: input.entityId, id: input.id, importance, pinned: Boolean(pinned), eventAt: body.eventAt ?? null, at: this.now() });
      return this.store.memory(this.store.db.prepare('SELECT * FROM memory_items WHERE id=?').get(row.id));
    });
  }
  markMemoryPublic(input){
    closed(input,['entityId','id']);
    return this.store.transaction(()=>{
      this.entity(input.entityId);
      const row=this.store.db.prepare('SELECT * FROM memory_items WHERE entity_id=? AND id=?').get(input.entityId,input.id);
      // A digest paraphrases one person's private conversation: it is never made public.
      // Nor is an intent: her to-do about one person stays that person's.
      // Nor anything of her own (self-items.js): it is read in her own conversation and nowhere else.
      // Nor a person's portrait (portrait.js): it stands in that person's own conversation only.
      if(!row||row.kind==='inner'||row.kind==='digest'||row.kind==='intent'||row.collection==='appraisals'||row.collection==='portrait'||row.collection==='relations'||row.person_id===SELF_PERSON||SELF_ITEM_KINDS.includes(row.kind))fail('FORBIDDEN','Not a public material',403);
      if(PRIVATE_TEXT.test(memoryContent(JSON.parse(row.body))))fail('FORBIDDEN','Sensitive material requires a separate explicit process',403);
      const body={
        ...JSON.parse(row.body),visibility:'public'
      };
      this.store.db.prepare("UPDATE memory_items SET visibility='public',body=?,revision=? WHERE id=?").run(JSON.stringify(body),this.store.nextRevision(),row.id);
      this.store.audit({
        type:'memory.public-authorized',entityId:input.entityId,id:input.id,at:this.now()
      });
      return publicEntry(this.store.memory(this.store.db.prepare('SELECT * FROM memory_items WHERE id=?').get(row.id)));
    });
  }
  writePrivateDiary(input){
    closed(input,['entityId','text','sourceIds'],['entityId','text']);
    text(input.text,4000);
    const ids=input.sourceIds?.length?uniqueIds(input.sourceIds):[];
    return this.store.transaction(()=>this.saveDiary(input.entityId,'private',input.text,ids));
  }
  saveDiary(entityId,kind,body,sourceIds){
    this.entity(entityId);
    for(const id of sourceIds){
      const item=this.store.db.prepare('SELECT * FROM memory_items WHERE entity_id=? AND id=?').get(entityId,id);
      if(!item||item.status!=='active'||(kind==='public'&&(item.visibility!=='public'||item.kind==='inner')))fail('FORBIDDEN','Diary sources unavailable',403);
    }
    const id=randomUUID(),
    revision=this.store.nextRevision();
    this.store.db.prepare('INSERT INTO diaries(id,entity_id,kind,status,revision,world_at,body) VALUES(?,?,?,?,?,?,?)').run(id,entityId,kind,kind==='public'?'draft':'private',revision,this.worldStatus().worldNow,JSON.stringify({
      text:body
    }));
    for(const sourceId of sourceIds)this.store.db.prepare('INSERT INTO diary_sources(diary_id,memory_id) VALUES(?,?)').run(id,sourceId);
    // A private diary's tokens (self-records.js): found by her memory tools in her own conversation.
    if(kind==='private'&&this.store.diaryTokens)indexDiary(this.store.db,entityId,id,body);
    this.store.audit({
      type:'diary.saved',entityId,id,kind,revision,sourceIds,at:this.now()
    });
    return{
      id,
      status:kind==='public'?'draft':'private',
      revision,
      sourceIds
    };
  }
  publishDiary(input){
    closed(input,['entityId','id']);
    return this.store.transaction(()=>{
      this.entity(input.entityId);
      const row=this.store.db.prepare("SELECT * FROM diaries WHERE entity_id=? AND id=? AND kind='public'").get(input.entityId,input.id);
      if(!row)fail('NOT_FOUND','Public draft not found',404);
      const revision=this.store.nextRevision();
      this.store.db.prepare("UPDATE diaries SET status='published',revision=? WHERE id=?").run(revision,row.id);
      this.store.audit({
        type:'diary.published',entityId:input.entityId,id:row.id,revision,at:this.now()
      });
      return{
        id:row.id,status:'published',revision
      };
    });
  }
  forgetPreview(input){
    closed(input,['entityId','ids']);
    const e=this.entity(input.entityId),
    selected=uniqueIds(input.ids),
    memoryIds=new Set(),
    diaryIds=new Set(),
    sources=new Set();
    for(const id of selected){
      if(this.store.db.prepare('SELECT id FROM memory_items WHERE entity_id=? AND id=?').get(e.id,id))memoryIds.add(id);
      else if(this.store.db.prepare('SELECT id FROM diaries WHERE entity_id=? AND id=?').get(e.id,id))diaryIds.add(id);
      else if(this.store.db.prepare('SELECT id FROM observations WHERE entity_id=? AND id=? AND forgotten=0').get(e.id,id))sources.add(id);
      else fail('NOT_FOUND','Selected memory or source not found',404);
    }
    // Her own items (self-items.js) name what they were made from in `derivedFrom` (IDs only). One made from a
    // removed diary or a removed memory goes with it; so does every item made from such an item (a `want` from a
    // `wonder`, a self document from either), and every later version of a removed self-document version (it
    // carries that version's words on, so the document of that persona card is left empty).
    const selfDerived=field=>this.store.db.prepare(`SELECT m.id FROM memory_items m,json_each(m.body,'$.derivedFrom.${field}') j WHERE m.entity_id=? AND m.collection='notes' AND m.kind IN (${SELF_ITEM_KINDS_SQL}) AND j.value=?`),
    fromDiary=selfDerived('diaries'),fromMemory=selfDerived('memories'),fromInitiative=selfDerived('initiative'),
    laterDoc=this.store.db.prepare("SELECT id FROM memory_items WHERE entity_id=? AND collection='notes' AND kind='selfdoc' AND json_extract(body,'$.previousId')=?"),
    legacyName=this.store.db.prepare(`SELECT json_extract(body,'$.legacyId') AS legacyId FROM memory_items WHERE id=? AND person_id='${SELF_PERSON}' AND kind IN (${SELF_RECORD_KINDS_SQL}) AND json_extract(body,'$.legacyId') IS NOT NULL`);
    // Sources and memories (memory_sources; owner rule): a memory selected itself goes with every source it has (its
    // messages are forgotten too), and so does one of her own reached below. A memory reached only through forgotten
    // messages goes when every one of its sources is forgotten, or when its current text has nothing left to stand on
    // (`valueFrom`: every message one part of it was said in is forgotten); it then forgets nothing more itself.
    // Otherwise it stays, with the forgotten ones taken off its sources (`fewerSources`, below), and evidence quoting a
    // forgotten message is replaced by a remaining source without a quote (forgetApply).
    const pulling=new Set(memoryIds),pull=id=>{memoryIds.add(id);pulling.add(id);},
    sourcesOf=this.store.db.prepare('SELECT observation_id FROM memory_sources WHERE memory_id=?'),
    holders=this.store.db.prepare('SELECT m.id,m.body FROM memory_items m JOIN memory_sources s ON s.memory_id=m.id WHERE m.entity_id=? AND s.observation_id=?'),
    // A relation between two people (relations.js): both of its rows go with any fact it cites, and with either row.
    relationsOf=this.store.db.prepare("SELECT p.id FROM memory_items m JOIN memory_items p ON p.entity_id=m.entity_id AND p.collection='relations' AND json_extract(p.body,'$.pairId')=json_extract(m.body,'$.pairId') WHERE m.entity_id=? AND m.collection='relations' AND (m.id=? OR EXISTS (SELECT 1 FROM json_each(m.body,'$.sources') j WHERE j.value=?))"),
    complete=id=>sourcesOf.all(id).every(r=>sources.has(r.observation_id));
    const expand=()=>{
      let changed=true;
      while(changed){
        const n=memoryIds.size+sources.size+diaryIds.size;
        for(const id of pulling)for(const r of sourcesOf.all(id))sources.add(r.observation_id);
        for(const source of sources)for(const r of holders.all(e.id,source))if(!memoryIds.has(r.id)&&(complete(r.id)||valueFrom(JSON.parse(r.body)).some(part=>part.every(id=>sources.has(id)))))memoryIds.add(r.id);
        // One way: a digest derived from a forgotten observation goes with it. A digest has no evidence
        // row, so it pulls in neither the other observations it covers nor their memories.
        for(const source of sources)for(const r of this.store.db.prepare("SELECT m.id FROM memory_items m,json_each(m.body,'$.derivedFrom') j WHERE m.entity_id=? AND m.kind='digest' AND j.value=?").all(e.id,source))memoryIds.add(r.id);
        for(const id of memoryIds)for(const r of this.store.db.prepare('SELECT d.id FROM diaries d JOIN diary_sources s ON s.diary_id=d.id WHERE d.entity_id=? AND s.memory_id=?').all(e.id,id))diaryIds.add(r.id);
        for(const id of diaryIds)for(const r of fromDiary.all(e.id,id))pull(r.id);
        for(const id of memoryIds)for(const r of [...fromMemory.all(e.id,id),...laterDoc.all(e.id,id)])pull(r.id);
        // One of her records (self-records.js) takes along her own items made from it (a diary written from it is
        // reached above, by its diary_sources row).
        // (One written by a release before records had IDs is named by its old name in what was made from it.)
        for(const id of memoryIds)for(const name of [id,legacyName.get(id)?.legacyId].filter(Boolean))for(const r of fromInitiative.all(e.id,name))pull(r.id);
        for(const id of [...memoryIds])for(const r of relationsOf.all(e.id,id,id))memoryIds.add(r.id);
        changed=n!==memoryIds.size+sources.size+diaryIds.size;
      }
    };
    expand();
    // A diary written after reading a removed diary goes too: one hop, no further.
    const readerDiaryIds=this.store.db.prepare("SELECT DISTINCT d.id,j.value AS readId FROM diaries d,json_each(d.body,'$.readDiaryIds') j WHERE d.entity_id=?").all(e.id).filter(row=>diaryIds.has(row.readId)).map(row=>row.id);
    for(const id of readerDiaryIds)diaryIds.add(id);
    // Her own items made from a diary that goes for that reason go as well (the hop above is not taken again).
    expand();
    // Her private time (initiations.js `forgetInitiative`): a wake-up whose briefing showed something that goes
    // loses the moods and notes she wrote in it and her reasons for reaching out; her own items made from those
    // moods and notes go too, and what was made from them. One hop: a wake-up that only showed an item removed
    // from here on is not looked for again.
    const initiative=this.forgetInitiative(new Set([...memoryIds,...diaryIds]));
    // Her records are rows (self-records.js): one reached above (selected, or nothing else) is listed with the
    // records of her private time, and every record that goes is one of the memory IDs, so a diary written from it
    // goes (diary_sources), with what the reflection made of it, as when a chat is forgotten.
    const recordKind=this.store.db.prepare(`SELECT kind FROM memory_items WHERE id=? AND person_id=? AND collection='notes' AND kind IN (${SELF_RECORD_KINDS_SQL})`);
    for(const id of memoryIds){
      const list={mood:'moodIds',essay:'noteIds',activity:'activityIds'}[recordKind.get(id,SELF_PERSON)?.kind];
      if(list&&!(initiative[list]??=[]).includes(id))initiative[list].push(id);
    }
    if(initiative.activityIds?.length===0)delete initiative.activityIds;
    const before=new Set(diaryIds);
    for(const id of [...initiative.moodIds,...initiative.noteIds,...(initiative.activityIds??[])])pull(id);
    expand();
    // The one hop of readers above, for a diary that goes only now (written from a record that goes).
    const lateReaders=this.store.db.prepare("SELECT DISTINCT d.id,j.value AS readId FROM diaries d,json_each(d.body,'$.readDiaryIds') j WHERE d.entity_id=?").all(e.id).filter(row=>diaryIds.has(row.readId)&&!before.has(row.readId)&&!diaryIds.has(row.id)).map(row=>row.id);
    for(const id of lateReaders){diaryIds.add(id);readerDiaryIds.push(id);}
    if(lateReaders.length)expand();
    // A diary that holds more than what is being forgotten (it used other material too) is removed whole.
    const mixedDiaryIds=new Set([...diaryIds].filter(id=>this.store.db.prepare('SELECT memory_id FROM diary_sources WHERE diary_id=?').all(id).some(source=>!memoryIds.has(source.memory_id))));
    for(const id of readerDiaryIds)mixedDiaryIds.add(id);
    // Memories that stay with fewer sources: each with how many of its sources are forgotten and how many are left.
    const fewerSources=[];
    for(const source of sources)for(const r of holders.all(e.id,source))if(!memoryIds.has(r.id)&&!fewerSources.some(row=>row.id===r.id)){
      const all=sourcesOf.all(r.id).map(row=>row.observation_id);
      fewerSources.push({id:r.id,dropped:all.filter(id=>sources.has(id)).length,left:all.filter(id=>!sources.has(id)).length});
    }
    // A current memory that goes only because its text was written from a forgotten message (not every source of it is
    // forgotten, and it was not selected) gives way to what it replaced: the versions it superseded that stay (one
    // that goes too is passed over for the ones it superseded). They are active again with their own sources and
    // text, which never came from what is forgotten. A memory that goes with every source, or that was selected,
    // brings nothing back (a superseded version only comes back by this path).
    const restored=[],statusOf=this.store.db.prepare('SELECT status FROM memory_items WHERE id=?'),replacedBy=this.store.db.prepare('SELECT id FROM memory_items WHERE entity_id=? AND superseded_by=? ORDER BY revision,id');
    const restore=(id,replaces,seen=new Set())=>{
      for(const r of replacedBy.all(e.id,id)){
        if(seen.has(r.id))continue;
        seen.add(r.id);
        if(memoryIds.has(r.id))restore(r.id,replaces,seen);
        else if(!restored.some(row=>row.id===r.id))restored.push({id:r.id,replaces});
      }
    };
    for(const id of memoryIds)if(!pulling.has(id)&&statusOf.get(id)?.status==='active'&&sourcesOf.all(id).length&&!complete(id))restore(id,id);
    // Diaries that stay but may still speak of what is forgotten: the retrieval tokens of the forgotten text,
    // looked for in every remaining diary. A hint for the owner, who decides diary by diary; nothing is removed.
    // (Her records that go are not part of it: they are what was written after, not what is forgotten.)
    const forgotten=uniqueTokens([...[...memoryIds].map(id=>JSON.parse(this.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id).body)).filter(body=>!(body.personId===SELF_PERSON&&SELF_RECORD_KINDS.includes(body.kind))).map(memoryContent),
      ...[...sources].map(id=>JSON.parse(this.store.db.prepare('SELECT body FROM observations WHERE id=?').get(id).body).text??'')].join('\n')).filter(token=>token.length>=2),
    mentionDiaryIds=!forgotten.length?[]:this.store.db.prepare('SELECT id,body FROM diaries WHERE entity_id=? ORDER BY revision DESC').all(e.id).filter(row=>{
      if(diaryIds.has(row.id))return false;
      const text=String(JSON.parse(row.body).text??'').normalize('NFKC').toLowerCase();
      return forgotten.filter(token=>text.includes(token)).length>=Math.min(2,forgotten.length);
    }).slice(0,50).map(row=>row.id);
    const selfRows=[...memoryIds].map(id=>this.store.db.prepare(`SELECT id,kind,status FROM memory_items WHERE id=? AND person_id=? AND kind IN (${SELF_ITEM_KINDS_SQL})`).get(id,SELF_PERSON)).filter(Boolean);
    // Her moods and notes that stay but may still speak of what is forgotten (the same hint as for the diaries):
    // those written before a wake-up kept what its briefing showed are never removed above, only listed here.
    const removedRecords=new Set([...initiative.moodIds,...initiative.noteIds]),
    mentionInitiative=!forgotten.length?[]:this.selfRecords().filter(record=>{
      if(removedRecords.has(record.id))return false;
      const text=record.text.normalize('NFKC').toLowerCase();
      return forgotten.filter(token=>text.includes(token)).length>=Math.min(2,forgotten.length);
    }).slice(0,50).map(({kind,id,text})=>({kind,id,text}));
    // A person's portrait (portrait.js), every version: each sentence names what it rests on (`from`, memory IDs). A
    // sentence citing anything that goes is removed from it (a version left with no sentence goes whole); the owner's
    // lock does not hold it back. A version selected itself goes whole, with the rest above.
    const portraitRows=this.store.db.prepare("SELECT id,body FROM memory_items WHERE entity_id=? AND collection='portrait'").all(e.id).filter(row=>!memoryIds.has(row.id)).map(row=>({id:row.id,sentences:JSON.parse(row.body).sentences??[]})),
    touches=sentence=>(sentence.from??[]).some(id=>memoryIds.has(id)),
    portraits=portraitRows.filter(row=>row.sentences.some(touches)).map(row=>({id:row.id,removed:row.sentences.filter(touches).length,left:row.sentences.filter(sentence=>!touches(sentence)).length}));
    const sourceEvents=[...sources].map(id=>this.store.db.prepare('SELECT capability_id AS capabilityId,stream_id AS streamId,event_id AS eventId FROM observations WHERE id=?').get(id));
    // Scope: a person-private memory could only have reached that person's own
    // conversations (and its source streams). Public/unowned material, or a
    // selection with no bound stream, retires every conversation (entity epoch).
    const allStreams=this.store.db.prepare('SELECT capability_id AS capabilityId,stream_id AS streamId,person_id AS personId FROM streams WHERE entity_id=? ORDER BY capability_id,stream_id').all(e.id);
    let entityWide=false;
    const people=new Set();
    for(const id of memoryIds){
      const row=this.store.db.prepare('SELECT person_id,visibility,kind,body FROM memory_items WHERE id=?').get(id);
      if(!row.person_id||row.visibility==='public')entityWide=true;
      else people.add(row.person_id);
      // A group digest (bound to the group's scope key, so the group's own conversation is already in) may also have
      // been read in the private conversations of the group's members: every person an account with a member row in
      // that group is bound to, those who have left included, has their conversations retired with it.
      const body=row.kind==='digest'&&this.store.groups?JSON.parse(row.body):null;
      if(body?.scope?.kind==='group')for(const member of this.store.db.prepare('SELECT DISTINCT a.person_id AS personId FROM group_members g JOIN actors a ON a.capability_id=g.capability_id AND a.actor_id=g.actor_id WHERE g.capability_id=? AND g.stream_id=?').all(body.capabilityId,body.streamId))people.add(member.personId);
    }
    const sourceStreams=new Set(sourceEvents.map(event=>`${event.capabilityId}\u0000${event.streamId}`));
    const scoped=allStreams.filter(stream=>people.has(stream.personId)||sourceStreams.has(`${stream.capabilityId}\u0000${stream.streamId}`));
    if(!scoped.length)entityWide=true;
    // Her own conversation (the private wake-up) has read cards made of people's intents and digests: whatever is
    // forgotten, it is retired too, so its session goes with the rest.
    for(const stream of allStreams)if(stream.personId===SELF_PERSON&&!scoped.includes(stream))scoped.push(stream);
    return{
      entityId:e.id,
      memoryEpoch:e.memory_epoch,
      revision:this.store.get('revision'),
      ids:selected,
      expandedIds:[...memoryIds,
      ...diaryIds],
      memoryIds:[...memoryIds],
      // Of those, the machine digests (for the preview: "digests removed along").
      digestIds:[...memoryIds].filter(id=>this.store.db.prepare("SELECT 1 FROM memory_items WHERE id=? AND kind='digest'").get(id)),
      diaryIds:[...diaryIds],
      // Of those, the diaries that also hold other content (other people's, or other days'): removed whole.
      mixedDiaryIds:[...mixedDiaryIds],
      mentionDiaryIds,
      // Of the memory IDs: her own items that go along (self-items.js) and the versions of her self document, and
      // whether a current version is among them (the document of that persona card is then empty).
      selfItemIds:selfRows.filter(row=>row.kind!=='selfdoc').map(row=>row.id),
      selfDocIds:selfRows.filter(row=>row.kind==='selfdoc').map(row=>row.id),
      selfDocCleared:selfRows.some(row=>row.kind==='selfdoc'&&row.status==='active'),
      // What goes of her private time: the wake-ups whose briefing showed something removed, the moods and notes she
      // wrote in them, how many of her reasons are blanked, the waiting requests that are closed (IDs and a count).
      initiative,
      // Moods and notes that stay but share retrieval tokens with the forgotten text (at most 50, with their text): for
      // the owner to decide one by one (a forget of that one).
      mentionInitiative,
      // Portrait versions that lose sentences (`removed`, how many; `left`, how many stay: none, and the version goes).
      portraits,
      // Memories that stay, with their forgotten sources taken off (`dropped` of them; `left` still stand), and earlier
      // versions that are current again in place of one that goes (`replaces`: which).
      fewerSources,
      restored,
      sourceObservationIds:[...sources],
      sourceEvents,
      affectedStreams:(entityWide?allStreams:scoped).map(({capabilityId,streamId})=>({capabilityId,streamId})),
      epochScope:entityWide?'entity':'streams',
      externalCleanupRequired:true
    };
  }
  forgetApply(input){
    closed(input,['entityId','ids','expectedMemoryEpoch','expectedRevision'],['entityId','ids','expectedMemoryEpoch']);
    integer(input.expectedMemoryEpoch);
    return this.store.transaction(()=>{
      if(!this.worldStatus().paused)fail('CONFLICT','Pause the world before forgetting',409);
      const preview=this.forgetPreview({
        entityId:input.entityId,ids:input.ids
      });
      if(preview.memoryEpoch!==input.expectedMemoryEpoch||(input.expectedRevision!==undefined&&preview.revision!==input.expectedRevision))fail('CONFLICT','Forget preview is stale',409);
      // Merge backups are whole copies of the database: all deleted, and no merge can be undone (person-merge.js).
      this.forgetInPersonMerges();
       const people=new Set();
      for(const id of preview.memoryIds){
        const row=this.store.db.prepare('SELECT person_id FROM memory_items WHERE id=?').get(id);
        if(row?.person_id)people.add(row.person_id);
        this.store.db.prepare('DELETE FROM memory_items WHERE id=? AND entity_id=?').run(id,input.entityId);
        // A consolidation receipt names the digest it wrote (a hash, no text).
        this.store.db.prepare("DELETE FROM diary_receipts WHERE diary_id=? AND kind='consolidation'").run(id);
      }
      // Portraits: the sentences citing what goes are removed, in every version (the preview's list, worked out again
      // here against the same closure).
      for(const portrait of preview.portraits){
        const row=this.store.db.prepare("SELECT body FROM memory_items WHERE id=? AND collection='portrait'").get(portrait.id);
        if(!row)continue;
        const body=JSON.parse(row.body),gone=new Set(preview.memoryIds);
        body.sentences=(body.sentences??[]).filter(sentence=>!(sentence.from??[]).some(id=>gone.has(id)));
        if(body.sentences.length)this.store.db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify(body),portrait.id);
        else this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(portrait.id);
      }
      // Memories that stay: the forgotten sources come off, and nothing of a forgotten message stays in the body (its
      // parts in `valueFrom`; evidence that quoted it gives way to a remaining source, unquoted).
      const gone=new Set(preview.sourceObservationIds);
      for(const {id} of preview.fewerSources){
        for(const source of gone)this.store.db.prepare('DELETE FROM memory_sources WHERE memory_id=? AND observation_id=?').run(id,source);
        const row=this.store.db.prepare('SELECT body FROM memory_items WHERE id=?').get(id);
        if(!row)continue;
        const body=JSON.parse(row.body);let changed=false;
        if(Array.isArray(body.valueFrom)){body.valueFrom=valueFrom(body).map(part=>part.filter(source=>!gone.has(source)));changed=true;}
        if(body.evidence?.observationId&&gone.has(body.evidence.observationId)){
          const left=this.store.db.prepare('SELECT observation_id FROM memory_sources WHERE memory_id=? ORDER BY observation_id').all(id).map(r=>r.observation_id),
          wanted=valueFrom(body).flat().find(source=>left.includes(source))??left[0],
          source=wanted&&this.store.db.prepare('SELECT id,body FROM observations WHERE id=?').get(wanted);
          if(source){const o=JSON.parse(source.body);body.evidence={observationId:source.id,role:o.role,actorId:o.actorId,streamId:o.streamId,at:o.at,...(o.transcript?{transcript:true}:{})};}
          else delete body.evidence;
          changed=true;
        }
        if(changed)this.store.db.prepare('UPDATE memory_items SET body=? WHERE id=?').run(JSON.stringify(body),id);
      }
      // Earlier versions current again in place of one that went (their retrieval tokens are made again from their
      // text; alias words given with them are not kept anywhere and do not come back).
      for(const {id} of preview.restored){
        const row=this.store.db.prepare("SELECT body FROM memory_items WHERE id=? AND status='superseded'").get(id);
        if(!row)continue;
        this.store.db.prepare("UPDATE memory_items SET status='active',superseded_by=NULL,revision=? WHERE id=?").run(this.store.nextRevision(),id);
        const body=JSON.parse(row.body),insert=this.store.db.prepare('INSERT OR IGNORE INTO memory_tokens(entity_id,token,memory_id) VALUES(?,?,?)');
        for(const token of new Set(tokenize([body.key,body.value,body.summary,body.text].filter(v=>typeof v==='string').join(' '))))insert.run(input.entityId,token,id);
      }
      for(const id of preview.diaryIds){
        this.store.db.prepare('DELETE FROM diary_receipts WHERE diary_id=?').run(id);
        // Its tokens (self-records.js; the foreign key removes them as well).
        if(this.store.diaryTokens)this.store.db.prepare('DELETE FROM diary_tokens WHERE diary_id=?').run(id);
        this.store.db.prepare('DELETE FROM diaries WHERE id=? AND entity_id=?').run(id,input.entityId);
      }
      for(const id of preview.sourceObservationIds){
        const row=this.store.db.prepare('SELECT * FROM observations WHERE id=? AND entity_id=?').get(id,input.entityId);
        if(!row)continue;
        this.store.db.prepare('INSERT OR IGNORE INTO source_tombstones(entity_id,capability_id,stream_id,event_id,observation_id) VALUES(?,?,?,?,?)').run(input.entityId,row.capability_id,row.stream_id,row.event_id,id);
        const metadata=JSON.parse(row.body);
        metadata.text='';
        this.store.db.prepare("UPDATE observations SET canonical='',body=?,forgotten=1 WHERE id=?").run(JSON.stringify(metadata),id);
        this.store.db.prepare("UPDATE inbox SET body='{}',canonical='',forgotten=1,status=CASE WHEN status='pending' THEN 'rejected' ELSE status END,receipt=CASE WHEN status='pending' THEN json_set(receipt,'$.status','rejected','$.reason','source_forgotten') ELSE receipt END WHERE observation_id=?").run(id);
         for(const audit of this.store.db.prepare("SELECT seq,body FROM audit WHERE json_extract(body,'$.observationId')=?").all(id)){
          const old=JSON.parse(audit.body);
          this.store.db.prepare('UPDATE audit SET body=? WHERE seq=?').run(JSON.stringify({
            type:old.type,entityId:input.entityId,proposalId:old.proposalId,observationId:id,status:old.status,revision:old.revision,at:old.at,contentErased:true
          }),audit.seq);
        }
      }
      for(const person of people){
        const score=this.store.db.prepare("SELECT COALESCE(SUM(json_extract(body,'$.delta')),0) AS score FROM memory_items WHERE entity_id=? AND person_id=? AND collection='appraisals'").get(input.entityId,person).score;
        this.store.db.prepare('UPDATE relationships SET body=? WHERE entity_id=? AND person_id=?').run(JSON.stringify({
          score:Math.min(100,score)
        }),input.entityId,person);
      }
      this.store.db.prepare('DELETE FROM maintenance_tasks WHERE entity_id=?').run(input.entityId);
      // How far she got with a timed intent was written in the conversation: it goes with every conversation that restarts.
      const progress="UPDATE memory_items SET body=json_remove(body,'$.progress','$.progressAt') WHERE entity_id=? AND kind='intent' AND json_extract(body,'$.progress') IS NOT NULL";
      if(preview.epochScope==='entity')this.store.db.prepare(progress).run(input.entityId);
      else for(const stream of preview.affectedStreams)this.store.db.prepare(`${progress} AND person_id=(SELECT person_id FROM streams WHERE capability_id=? AND stream_id=?)`).run(input.entityId,stream.capabilityId,stream.streamId);
      // Her private time: the moods, notes and reasons made after reading what is now gone (the same set the preview listed).
      this.forgetInitiativeApply(preview.initiative);
      // Her night: a summary made from a forgotten message is dropped and made again (initiations.js `forgetNight`).
      this.forgetNight(preview);
      // Entity-wide: bump the entity epoch (every conversation restarts). Scoped:
      // bump only the affected streams, so other people's sessions survive.
      if(preview.epochScope==='entity')this.store.db.prepare('UPDATE entities SET memory_epoch=? WHERE id=?').run(preview.memoryEpoch+1,input.entityId);
      else{
        const bumps=this.streamBumps(),own=bumps[input.entityId]||={};
        for(const stream of preview.affectedStreams){
          const key=`${stream.capabilityId}\u0000${stream.streamId}`;
          own[key]=(own[key]??0)+1;
        }
        this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('streamEpochs',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(bumps));
      }
      const entity=this.entity(input.entityId),
      affectedStreams=preview.affectedStreams.map(stream=>({...stream,memoryEpoch:this.streamEpoch(entity,stream.capabilityId,stream.streamId)})),
      epoch=preview.epochScope==='entity'?entity.memory_epoch:Math.max(...affectedStreams.map(stream=>stream.memoryEpoch));
      const id=randomUUID(),job={
        id,entityId:input.entityId,memoryEpoch:epoch,epochScope:preview.epochScope,affectedStreams,sourceObservationIds:preview.sourceObservationIds,sourceEvents:preview.sourceEvents
      };
      this.store.db.prepare('INSERT INTO cleanup_jobs(id,entity_id,epoch,status,body) VALUES(?,?,?,?,?)').run(id,input.entityId,epoch,'pending',JSON.stringify(job));
      this.store.audit({
        type:'memory.forgotten',entityId:input.entityId,ids:preview.expandedIds,memoryEpoch:epoch,epochScope:preview.epochScope,revision:this.store.nextRevision(),at:this.now(),
        // Counts only, and only when something of her private time went along.
        // How many portrait versions lost sentences, when any did.
        ...(preview.portraits.length?{portraits:preview.portraits.length}:{}),
        ...(preview.initiative.wakeIds.length||preview.initiative.activityIds?.length?{initiative:{wakes:preview.initiative.wakeIds.length,moods:preview.initiative.moodIds.length,notes:preview.initiative.noteIds.length,reasons:preview.initiative.reasons,requests:preview.initiative.requestIds.length,...(preview.initiative.activityIds?.length?{activities:preview.initiative.activityIds.length}:{})}}:{})
      });
      return{
        ...job,coreErased:true,externalCleanup:{
          status:'pending',id
        },complete:false
      };
    });
  }
  /** Removes her own items (self-items.js) made from one of her moods or notes (`derivedFrom.initiative`), and what
   * was made from those items; returns their IDs. Inside the caller's transaction (initiations.js `deleteSelfRecord`). */
  removeSelfItemsFrom(recordId){
    const derived=field=>this.store.db.prepare(`SELECT m.id FROM memory_items m,json_each(m.body,'$.derivedFrom.${field}') j WHERE m.collection='notes' AND m.kind IN (${SELF_ITEM_KINDS_SQL}) AND j.value=?`),
    fromMemory=derived('memories'),laterDoc=this.store.db.prepare("SELECT id FROM memory_items WHERE collection='notes' AND kind='selfdoc' AND json_extract(body,'$.previousId')=?"),
    found=new Set(derived('initiative').all(recordId).map(row=>row.id));
    for(let n=-1;n!==found.size;){
      n=found.size;
      for(const id of found)for(const row of [...fromMemory.all(id),...laterDoc.all(id)])found.add(row.id);
    }
    for(const id of found)this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(id);
    return[...found];
  }
  cleanupPending(){
    return this.store.db.prepare("SELECT body FROM cleanup_jobs WHERE status='pending' ORDER BY rowid").all().map(r=>JSON.parse(r.body));
  }
  /** The confirmation table of the cleanup jobs, kept in the existing metadata table (no schema change):
   * `{ [jobId]: { parties: { [party]: { at, report } }, completedAt?, by? } }`. Every pending job that somebody has
   * confirmed is in it, and the newest CLEANUP_KEPT closed ones (for the operator's list). */
  cleanupAcks(){
    const row=this.store.db.prepare("SELECT value FROM metadata WHERE key='cleanupAcks'").get();
    return row?JSON.parse(row.value):{};
  }
  saveCleanupAcks(acks){
    const closedIds=Object.keys(acks).filter(id=>acks[id].completedAt!==undefined).sort((a,b)=>acks[a].completedAt-acks[b].completedAt);
    for(const id of closedIds.slice(0,Math.max(0,closedIds.length-CLEANUP_KEPT)))delete acks[id];
    this.store.db.prepare("INSERT INTO metadata(key,value) VALUES('cleanupAcks',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(acks));
  }
  /** Who keeps files of what a job forgets, and so must each confirm that theirs are gone before the world may
   * resume: `content` (the content service, when this deployment has one), and for every conversation channel the
   * job touches its `executor:<channel>` (the session files) and, when the channel's declaration names a forget
   * owner, its `bridge:<channel>`. Worked out from the job and the declarations each time, so a job an earlier
   * release created has the same parties. */
  cleanupParties(job){
    const channels=[...new Set([...job.affectedStreams,...job.sourceEvents].map(row=>row.capabilityId))].filter(id=>this.conversationChannel(id)).sort();
    return[...(this.contentService?['content']:[]),...channels.flatMap(id=>[...(channel(id)?.forget?.owner?[`bridge:${id}`]:[]),`executor:${id}`])];
  }
  /** Operator: every pending job and the latest closed ones, each with who has confirmed and who has not. */
  cleanupStatus(){
    const acks=this.cleanupAcks();
    return{
      jobs:this.store.db.prepare('SELECT id,status,body FROM cleanup_jobs ORDER BY rowid').all().filter(row=>row.status==='pending'||acks[row.id]).map(row=>{
        const job=JSON.parse(row.body),entry=acks[row.id]??{parties:{}},
        names=[...new Set([...(row.status==='pending'?this.cleanupParties(job):[]),...Object.keys(entry.parties??{})])];
        return{
          id:row.id,entityId:job.entityId,memoryEpoch:job.memoryEpoch,epochScope:job.epochScope??null,status:row.status,completedAt:entry.completedAt??null,completedBy:entry.by??null,
          parties:names.map(party=>({party,confirmed:Boolean(entry.parties?.[party]),at:entry.parties?.[party]?.at??null,report:entry.parties?.[party]?.report??null}))
        };
      })
    };
  }
  /** The content service's part of every pending job it has not confirmed (the whole job: it files by entity,
   * conversation and source message). Authority itself hands these over (server.js). */
  cleanupForContent(){
    const acks=this.cleanupAcks();
    return this.cleanupPending().filter(job=>!acks[job.id]?.parties?.content&&this.cleanupParties(job).includes('content'));
  }
  /** A channel's bridge or executor asks, with the channel's own credential, for the oldest job it has not confirmed:
   * only that channel's part of it (its conversations with their new epochs, its forgotten messages). */
  cleanupNext(capabilityId,input){
    closed(input,['party'],['party']);
    enumeration(input.party,CLEANUP_CHANNEL_PARTIES);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Not a conversation channel',403);
    const party=`${input.party}:${capabilityId}`,acks=this.cleanupAcks(),own=row=>row.capabilityId===capabilityId;
    for(const job of this.cleanupPending()){
      if(acks[job.id]?.parties?.[party]||!this.cleanupParties(job).includes(party))continue;
      return{
        job:{
          id:job.id,memoryEpoch:job.memoryEpoch,
          affectedStreams:job.affectedStreams.filter(own).map(stream=>({streamId:stream.streamId,memoryEpoch:stream.memoryEpoch??job.memoryEpoch})),
          sourceEvents:job.sourceEvents.filter(own).map(event=>({streamId:event.streamId,eventId:event.eventId}))
        }
      };
    }
    return{job:null};
  }
  cleanupAck(capabilityId,input){
    closed(input,['id','memoryEpoch','party','report'],['id','memoryEpoch','party']);
    enumeration(input.party,CLEANUP_CHANNEL_PARTIES);
    if(!this.conversationChannel(capabilityId))fail('FORBIDDEN','Not a conversation channel',403);
    const{party,...rest}=input;
    return this.cleanupConfirm(`${party}:${capabilityId}`,rest);
  }
  /** One party says its part of a job is gone (`report`: its own counts, numbers only). The first confirmation of a
   * party stands and saying it again changes nothing. The job closes with the last party's confirmation; that never
   * resumes the world. */
  cleanupConfirm(party,input){
    closed(input,['id','memoryEpoch','report'],['id','memoryEpoch']);
    text(input.id);
    integer(input.memoryEpoch);
    const report=input.report??{};
    if(report===null||typeof report!=='object'||Array.isArray(report)||Object.keys(report).length>16||Object.entries(report).some(([key,value])=>!/^[A-Za-z]{1,32}$/.test(key)||!Number.isSafeInteger(value)||value<0))fail('VALIDATION_ERROR','Cleanup report must be counts');
    return this.store.transaction(()=>{
      const row=this.store.db.prepare('SELECT * FROM cleanup_jobs WHERE id=?').get(input.id);
      if(!row||row.epoch!==input.memoryEpoch)fail('CONFLICT','Cleanup generation conflicts',409);
      if(row.status!=='pending')return{id:row.id,status:'complete',waiting:[]};
      const parties=this.cleanupParties(JSON.parse(row.body));
      if(!parties.includes(party))fail('FORBIDDEN','Not a party of this cleanup',403);
      const acks=this.cleanupAcks(),entry=acks[row.id]||={parties:{}};
      entry.parties[party]||={at:this.now(),report};
      const waiting=parties.filter(name=>!entry.parties[name]);
      if(!waiting.length){
        entry.completedAt=this.now();
        entry.by='parties';
        this.store.db.prepare("UPDATE cleanup_jobs SET status='complete' WHERE id=?").run(row.id);
        this.store.audit({
          type:'memory.external-cleanup',entityId:row.entity_id,id:row.id,memoryEpoch:row.epoch,report:{sdkPurged:true,localSourcesPurged:true,platform:'outside-control'},parties:entry.parties,revision:this.store.nextRevision(),at:this.now()
        });
      }
      this.saveCleanupAcks(acks);
      return{id:row.id,status:waiting.length?'pending':'complete',waiting};
    });
  }
  /** The operator's own word that a job's files are gone (the offline purge, ops/purge-execution.mjs): closes the
   * job whatever the parties have confirmed. */
  cleanupComplete(input){
    closed(input,['id','memoryEpoch','report']);
    integer(input.memoryEpoch);
    closed(input.report,['sdkPurged','localSourcesPurged','platform']);
    if(input.report.sdkPurged!==true||input.report.localSourcesPurged!==true||input.report.platform!=='outside-control')fail('CONFLICT','Controlled external erasure is not complete',409);
    return this.store.transaction(()=>{
      const row=this.store.db.prepare('SELECT * FROM cleanup_jobs WHERE id=?').get(input.id);
      if(!row||row.epoch!==input.memoryEpoch)fail('CONFLICT','Cleanup generation conflicts',409);
      this.store.db.prepare("UPDATE cleanup_jobs SET status='complete' WHERE id=?").run(row.id);
      if(row.status==='pending'){
        const acks=this.cleanupAcks();
        Object.assign(acks[row.id]||={parties:{}},{completedAt:this.now(),by:'operator'});
        this.saveCleanupAcks(acks);
      }
      this.store.audit({
        type:'memory.external-cleanup',entityId:row.entity_id,id:row.id,memoryEpoch:row.epoch,report:input.report,revision:this.store.nextRevision(),at:this.now()
      });
      return{
        id:row.id,status:'complete',controlledDataErased:true,platform:'outside-control'
      };
    });
  }
  /** Date recall: facts and experiences of that time, whatever their importance (background consolidation writes
   * facts at 0.7); pinned first, then by importance, newest first, bounded by `limit` and `budgetChars`. In her own
   * conversation also her own records and thoughts of that time (by when each was written; in her clean time only those
   * selfReach lets through), newest first, then her private diaries, each as her memory tools show them. */
  memoryRecall(capabilityId, input) {
    closed(input, ['streamId', 'fromAt', 'toAt', 'limit', 'budgetChars', 'windowFromAt'], ['streamId', 'fromAt', 'toAt']);
    const scope = contextScope(this.store, capabilityId, input.streamId);
    return this.#recalled(capabilityId, input.streamId, scope, this.#memoryRecall(capabilityId, input));
  }
  #memoryRecall(capabilityId, input) {
    const policy = capability(this.store, capabilityId).policy;
    const scope = contextScope(this.store, capabilityId, input.streamId);
    const entity = this.entity(scope.entityId),
    { records, diaries, clean } = this.selfReach(scope, capabilityId, input.streamId),
    visible = this.visibility(scope, policy, { digestsBefore: this.toolDigestsBefore(scope, policy, input.windowFromAt, capabilityId), records, clean });
    integer(input.fromAt);
    integer(input.toAt, input.fromAt);
    const limit = integer(input.limit ?? 8, 1, 16),
    budget = integer(input.budgetChars ?? 2400, 0, 16000);
    const rows = this.store.db.prepare(`SELECT m.* FROM memory_items m
      WHERE m.entity_id=? AND ${visible.sql} AND m.status='active'
      AND (m.collection IN ('facts','experiences')${records ? ` OR (m.collection='notes' AND m.kind IN (${SELF_RECORD_KINDS_SQL},${THOUGHT_KINDS_SQL}) AND m.person_id='${SELF_PERSON}')` : ''})
      AND COALESCE(json_extract(m.body,'$.eventAt'),json_extract(m.body,'$.evidence.at'),${records ? `CASE WHEN m.collection='notes' THEN json_extract(m.body,'$.at') END,` : ''}m.created_world_at) BETWEEN ? AND ?
      ORDER BY ${records ? "(m.collection='notes') DESC,COALESCE(json_extract(m.body,'$.at'),0) DESC," : ''}m.pinned DESC,m.importance DESC,m.revision DESC LIMIT ?`) .all(entity.id, ...visible.args, input.fromAt, input.toAt, limit);
    let remaining = budget;
    const items = rows.map(row => {
      const memory = this.store.memory(row);
      // One of her own records (her own conversation only): as search and read show it.
      if (isRecord(memory)) { const item = recordItem(memory, Math.min(1000, remaining)); remaining -= item.text.length; return item.text ? item : null; }
      // A digest (dated by the end of its dialogue, which is its eventAt): its safe fields only.
      if (memory.kind === 'digest') { const item = digestItem(memory, Math.min(1000, remaining), this.currentCardId(entity.id), this.memberLabel(scope, memory)); remaining -= item.summary.length; return item.summary ? item : null; }
      const content = memoryContent(memory).slice(0, Math.min(1000, remaining));
       remaining -= content.length;
       return {
        id: row.id, text: content, recordedAt: memory.recordedAt, eventAt: memory.eventAt, dateBasis: memory.eventAt === null ? 'recordedAt' : 'eventAt', importance: row.importance, pinned: Boolean(row.pinned), ...heardMark(memory)
      };
    }).filter(item => item?.text || item?.summary);
    // In her own conversation her private diaries of the current card written in that time come after, newest first.
    if (diaries) for (const row of this.#privateDiaries(entity.id).between(input.fromAt, input.toAt, Math.max(0, limit - items.length))) {
      const item = diaryItem(row, Math.min(1000, remaining));
      if (!item.text) break;
      remaining -= item.text.length; items.push(item);
    }
    return {
      entityId: entity.id,
      memoryEpoch: this.streamEpoch(entity, capabilityId, scope.streamId),
      items,
      kind: 'recall',
      isNewEvidence: false
    };
  }
  /** This person's unsettled intents (open and not lapsed), timed ones (intents.js TIMED) apart: those are `openTimedCount`. */
  openIntentCount(entityId,personId){
    return this.store.db.prepare(`SELECT COUNT(*) AS n FROM memory_items m WHERE m.entity_id=? AND m.person_id=? AND m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${OPEN_INTENT_SQL} AND NOT ${TIMED_SQL}`).get(entityId,personId,this.now()).n;
  }
  /** This person's unsettled timed intents. */
  openTimedCount(entityId,personId){
    return this.store.db.prepare(`SELECT COUNT(*) AS n FROM memory_items m WHERE m.entity_id=? AND m.person_id=? AND m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${OPEN_INTENT_SQL} AND ${TIMED_SQL}`).get(entityId,personId,this.now()).n;
  }
  /** Internal, for the private wake-up (6b): how many unsettled intents each person has, keyed by person ID.
   * `dueBy` (a Beijing day) counts only those whose day has come (that day or earlier). Counts only: no text, date
   * or ID of any intent. Not exposed on any route. */
  openIntentCounts({entityId=DEFAULT_ENTITY_ID,dueBy}={}){
    const e=this.entity(entityId);
    return Object.fromEntries(this.store.db.prepare(`SELECT m.person_id AS personId,COUNT(*) AS n FROM memory_items m WHERE m.entity_id=? AND m.person_id IS NOT NULL AND m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${OPEN_INTENT_SQL}${dueBy===undefined?'':" AND json_extract(m.body,'$.dueDate')<=?"} GROUP BY m.person_id`).all(e.id,this.now(),...(dueBy===undefined?[]:[dueBy])).map(row=>[row.personId,row.n]));
  }
  /** Internal, for the private wake-up and the turn she starts from it: one person's unsettled intents
   * `[{id,text,dueDate}]`, dated ones first by day. Read for that person's card in her own private space and for the
   * event block of that person's own conversation, nowhere else. Not exposed on any route. */
  openIntents(entityId,personId){
    // A timed one also gives its time and how it repeats (`at`, `repeat`), and the occurrence still to come (`nextAt`).
    return this.store.db.prepare(`SELECT m.id,json_extract(m.body,'$.text') AS text,json_extract(m.body,'$.dueDate') AS dueDate,json_extract(m.body,'$.timedAt') AS at,json_extract(m.body,'$.repeat') AS repeat,json_extract(m.body,'$.nextAt') AS nextAt,m.body FROM memory_items m WHERE m.entity_id=? AND m.person_id=? AND m.collection='notes' AND m.kind='intent' AND m.status='active' AND ${OPEN_INTENT_SQL}
      ORDER BY dueDate IS NULL,dueDate,m.revision`).all(entityId,personId,this.now()).map(row=>({id:row.id,text:String(row.text??''),dueDate:row.dueDate??null,...(typeof row.at==='string'?{at:row.at,repeat:row.repeat??'once',nextAt:row.nextAt??null}:{}),...(this.store.heard(JSON.parse(row.body))?{heard:true}:{})}));
  }
  /** Internal, for a person's card in the private wake-up: that person's newest machine digests (the rule of the
   * continuation block: active, private), newest first. Not exposed on any route. */
  recentDigests(entityId,personId,limit){
    const e=this.entity(entityId);
    return this.store.db.prepare(`SELECT m.* FROM memory_items m WHERE m.entity_id=? AND m.kind='digest' AND m.collection='experiences' AND m.status='active' AND m.visibility='private' AND m.person_id=?
      ORDER BY json_extract(m.body,'$.toAt') DESC,m.revision DESC LIMIT ?`).all(e.id,personId,limit).map(row=>this.store.memory(row));
  }
  /** Settles an open intent (state 'done'): a turn she started that used it was delivered. An intent that is not open
   * (settled, lapsed, gone) is left as it is: `{settled:false}`. */
  settleIntent({entityId=DEFAULT_ENTITY_ID,id}){
    identifier(id);
    return this.store.transaction(()=>this.settleIntentNow(entityId,id));
  }
  /** The same inside a transaction the caller already holds. */
  settleIntentNow(entityId,id){
    const e=this.entity(entityId),row=this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND id=? AND collection='notes' AND kind='intent' AND status='active'").get(e.id,id);
    if(!row||intentState(JSON.parse(row.body),this.now())!=='open')return{id,settled:false};
    const revision=this.store.nextRevision(),body={...JSON.parse(row.body),state:'done',settledAt:this.now()};
    this.store.db.prepare('UPDATE memory_items SET body=?,revision=? WHERE id=?').run(JSON.stringify(body),revision,row.id);
    this.store.audit({type:'memory.intent-settled',entityId:e.id,id:row.id,revision,at:this.now()});
    return{id,settled:true};
  }
  /** Operator: removes one intent (the owner's delete on the memory page). Not a forget: its source message and
   * anything else taken from it stay, and a conversation that already saw it keeps that run as it was. */
  deleteIntent(input){
    closed(input,['entityId','id']);
    identifier(input.id);
    return this.store.transaction(()=>{
      const e=this.entity(input.entityId),row=this.store.db.prepare("SELECT id FROM memory_items WHERE entity_id=? AND id=? AND collection='notes' AND kind='intent'").get(e.id,input.id);
      // Already gone (or not an intent): the page is out of date.
      if(!row)fail('CONFLICT','Intent not found',409);
      this.store.db.prepare('DELETE FROM memory_items WHERE id=?').run(row.id);
      const revision=this.store.nextRevision();
      this.store.audit({type:'memory.intent-deleted',entityId:e.id,id:row.id,revision,at:this.now()});
      return{id:row.id,deleted:true,revision};
    });
  }
  memoryStatus(){
    return{
      world:this.worldStatus(),
      entities:this.listEntities(),
      pendingExternalCleanup:this.cleanupPending().length
    };
  }
  /** Operator only, read-only: how many entries each category of the console's memory page lists in full (every state,
   * superseded included), counted the way that page sorts them: `digests` the machine digests; `selfNotes`
   * her own entries made in conversation (or by the operator); `facts` everything else of memory_items; `diary` every
   * diary; `essays` her moods and notes (all of them, self-records.js); `selfDoc` the persona cards with a current self document.
   * Numbers only. */
  memoryCounts(input={}){
    closed(input,['entityId'],[]);
    const e=this.entity(input.entityId??DEFAULT_ENTITY_ID),counts={facts:0,digests:0,essays:0,diary:0,selfDoc:0,selfNotes:0},docs=new Set();
    // A person's portrait (portrait.js) is none of these.
    for(const row of this.store.db.prepare("SELECT * FROM memory_items WHERE entity_id=? AND collection NOT IN ('portrait','relations')").all(e.id)){
      const entry=this.store.memory(row);
      if(entry.kind==='digest')counts.digests++;
      else if(entry.personId!==SELF_PERSON)counts.facts++;
      // Her own records: her moods and essays are `essays`; what she read or watched is in none of these lists.
      else if(SELF_RECORD_KINDS.includes(entry.kind)&&entry.type==='notes'){if(entry.kind!=='activity')counts.essays++;}
      // One of her own items the nightly reflection wrote is part of her self-knowledge, not of these lists.
      else if(SELF_ITEM_KINDS.includes(entry.kind)&&entry.by!=='operator'){if(entry.kind==='selfdoc'&&entry.status==='active'&&entry.type==='notes')docs.add(entry.cardId??DEFAULT_CARD_ID);}
      else counts.selfNotes++;
    }
    counts.selfDoc=docs.size;
    counts.diary=this.store.db.prepare('SELECT COUNT(*) AS n FROM diaries WHERE entity_id=?').get(e.id).n;
    return counts;
  }
}
