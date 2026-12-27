const assert = require('node:assert/strict');
const {notifySessions} = require('../runtime/server-connection.cjs');
const {notification} = require('../runtime/session.cjs');

module.exports = () => {
  const s = {key:'synthetic', id:'thread', turnId:'turn', items:[]};
  const offers = [];
  const deps = {server:{}, connecting:Promise.resolve(), activeConnection:{}, sessions:new Map([[s.key,s]]),
    isActive:()=>true, trusted:()=>true, target:()=>s, hasChat:()=>true,
    captureCompletion(){}, notification, publish(){}, offerComputerUse:async current=>offers.push(current)};
  const text = 'Computer Use native pipe is unavailable: synthetic (os error 2)';
  const item = {id:'tool', type:'mcpToolCall', status:'failed', server:'node_repl', tool:'js',
    result:{content:[{type:'text',text}]}};
  const emit = (patch={},turnId='turn')=>notifySessions(deps,{method:'item/completed',
    params:{threadId:s.id,turnId,item:{...item,...patch}}});
  emit({status:'completed'});
  emit({server:'other'});
  emit({result:null, arguments:{text}});
  emit({},'previous');
  s.mcpTask=true; emit(); s.mcpTask=false;
  deps.trusted=()=>false; emit(); deps.trusted=()=>true;
  assert.equal(offers.length,0);
  emit(); emit();
  assert.equal(offers.length,1);
  assert.equal(offers[0](),true);
  deps.isActive=()=>false;
  assert.equal(offers[0](),false);
  deps.isActive=()=>true;
  s.turnId=null; s.lastStartedTurnId='turn';
  assert.equal(offers[0](),true);
  s.lastStartedTurnId='later';
  assert.equal(offers[0](),false);
  s.lastStartedTurnId='turn';
  const connection=deps.connecting;
  deps.connecting=null;
  assert.equal(offers[0](),false);
  deps.connecting=connection;
  deps.server={};
  assert.equal(offers[0](),false);
  s.turnId='next';
  emit({result:null,error:{message:text}},'next');
  assert.equal(offers.length,2);
  deps.activeConnection={};
  assert.equal(offers[1](),false);
};
