'use strict';
// Replaces phrases the recognizer tends to mishear. All user text is literal.
const MAX=200, FROM=100, TO=200, TEXT=200000;
const keyOf=text=>text.trim().toLowerCase().replace(/\s+/gu,' ');

// Entries edited by hand in settings.json may be malformed: keep the usable ones.
function normalize(value) {
  const seen=new Set(), entries=[];
  for (const item of Array.isArray(value)?value:[]) {
    if (entries.length===MAX) break;
    if (typeof item?.from!=='string' || typeof item.to!=='string') continue;
    const from=item.from.trim().replace(/\s+/gu,' '), to=item.to.trim(), key=keyOf(from);
    if (!from || !to || from.length>FROM || to.length>TO || seen.has(key)) continue;
    seen.add(key);
    entries.push({from,to});
  }
  return entries;
}
// From the dialog: all entries or nothing, so that none disappears silently.
function validate(value) {
  const entries=normalize(value);
  return Array.isArray(value) && entries.length===value.length ? entries : null;
}
function replace(text,entries) {
  if (!entries.length) return text;
  const words=new Map(entries.map(({from,to})=>[keyOf(from),to]));
  const phrases=[...words.keys()].sort((a,b)=>b.length-a.length)
    .map(key=>key.replace(/[\\^$.*+?()[\]{}|/]/g,'\\$&').replace(/ /g,'\\s+'));
  const edge='[\\p{L}\\p{M}\\p{N}_]';
  const pattern=new RegExp(`(?<!${edge})(?:${phrases.join('|')})(?!${edge})`,'giu');
  const result=text.replace(pattern,found=>words.get(keyOf(found)) ?? found);
  return result.length>TEXT ? text : result;
}
module.exports={normalize,validate,replace};
