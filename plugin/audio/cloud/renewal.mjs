// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { hash } from './dashscope.mjs';

function ticketFor(db, scope, request, seq) {
  assert.match(scope.approval,/^[a-f0-9]{64}$/u);
  assert.ok(typeof scope.epoch==='string' && scope.epoch.length>0);
  const ticket=db.prepare('SELECT * FROM ingress WHERE session=? AND request=?').get(scope.session,request);
  assert.ok(ticket && Number.isSafeInteger(seq) && ticket.firstSeq<=seq && ticket.workspace===scope.workspace &&
    db.prepare('SELECT approval FROM ingress_approval WHERE session=? AND request=?')
      .get(scope.session,request)?.approval===scope.approval);
  return ticket;
}

export function verifyOriginalDailyAdmission(db, scope, {request,seq,plan,content}, active=true) {
  const stored=db.prepare('SELECT * FROM plans WHERE session=? AND request=?').get(scope.session,request);
  assert.ok(stored && stored.firstseq===seq && hash(stored.plan)===plan);
  const original=JSON.parse(stored.scope);
  assert.ok(original.sessionId===scope.session && original.workspaceId===scope.workspace &&
    original.approvalId===scope.approval && original.epoch===scope.epoch);
  const ticket=ticketFor(db,scope,request,seq);
  assert.ok(ticket.state==='admitted' && (content===undefined || content===ticket.digest));
  assert.match(ticket.digest,/^[a-f0-9]{64}$/u);
  if(active)assert.equal(db.prepare('SELECT epoch FROM scope_epoch WHERE session=?').get(scope.session)?.epoch,scope.epoch);
  return {stored,content:ticket.digest};
}

// The original media binding and session epoch stay immutable. A dated owner
// command separately authorizes dispatch against one new Beijing quota only.
export function readRenewal(db, task, quota, active=true) {
  const row=db.prepare('SELECT * FROM video_cloud_renewal WHERE task=? AND quota=?').get(task,quota);
  assert.ok(row && row.digest===hash(row.record),'Missing or changed owner renewal');
  const r=JSON.parse(row.record);
  const dailyQuota=/^bailian-daily-\d{4}-\d{2}-\d{2}$/u;
  assert.ok(r.task===task && r.quota===quota && dailyQuota.test(quota) && dailyQuota.test(r.originalQuota) &&
    r.originalQuota<quota && r.request===row.request);
  const actor=r.actor??r;
  const ticket=ticketFor(db,actor,r.request,r.seq);
  assert.ok(ticket.state==='admitted' && ticket.digest===r.content);
  if(r.actor){
    assert.ok(r.actor.session!==r.session && r.origin && r.origin.request!==r.request);
    assert.match(r.origin.content,/^[a-f0-9]{64}$/u);
    verifyOriginalDailyAdmission(db,r,{...r.origin,plan:r.plan},active);
  }
  if(active) {
    assert.equal(db.prepare('SELECT epoch FROM scope_epoch WHERE session=?').get(actor.session)?.epoch,actor.epoch);
    assert.ok(!db.prepare('SELECT 1 FROM video_stop WHERE task=?').get(task));
  }
  return {...r,digest:row.digest};
}

export function verifyRenewedBinding(gateway, binding, quota, digest, active=true) {
  const {owner,authorizationVersion,representation,cloudGrant}=binding;
  assert.match(digest,/^[a-f0-9]{64}$/u);
  const db=new DatabaseSync(resolve(gateway,'../../control.sqlite'),{readOnly:true});
  try {
    const r=readRenewal(db,owner.taskId,quota,active);
    assert.ok(digest===r.digest && owner.workspaceId===r.workspace && owner.sessionId===r.session &&
      r.epoch===authorizationVersion && hash(JSON.stringify(owner))===r.owner &&
      r.track===representation.digest && cloudGrant.windowId===r.bindingQuota);
    if(r.binding)assert.equal(hash(JSON.stringify(binding)),r.binding);
    else assert.equal(r.bindingQuota,quota);
  } finally { db.close(); }
}
