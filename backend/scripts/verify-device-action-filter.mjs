import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function verifyDeviceActionFilter(db, { manager, operator, otherManager, office, school, first }) {
  const [{ zone, version }] = await db.$queryRaw`SELECT current_setting('TimeZone') AS zone, current_setting('server_version_num')::int AS version`;
  assert.equal(zone, 'Asia/Tokyo');
  assert.equal(Math.floor(version / 10000), 16);
  const scans = '/api/scan-events';
  const exports = [scans + '/export', '/api/mail-jobs/export'];
  const event = await db.scanEvent.findUniqueOrThrow({ where: { id: first.scan_event_id } });
  const job = await db.mailJob.findUniqueOrThrow({ where: { id: first.mail_job_id } });
  const boundary = new Date('2025-07-03T14:59:59.123Z');
  const instant = '2025-07-03T23:59:59.123+09:00';
  const range = { location_id: office, created_from: instant, created_to: instant };
  const filtered = { ...range, status: 'sent', action: 'exit' };
  function fixture(action, offset = 0, status = 'sent') {
    const createdAt = new Date(boundary.getTime() + offset);
    const scan = { ...event, id: randomUUID(), action, createdAt, receivedAt: createdAt };
    const mail = { ...job, id: randomUUID(), scanEventId: scan.id, actionSnapshot: action, status, createdAt };
    return { scan, mail };
  }
  async function save(rows) {
    await db.scanEvent.createMany({ data: rows.map(row => row.scan) });
    await db.mailJob.createMany({ data: rows.map(row => row.mail) });
  }
  const originalExit = fixture('exit');
  const corrected = fixture('entry');
  const canceled = fixture('exit', 0, 'canceled');
  const unknown = fixture('unknown');
  await save([originalExit, corrected, canceled, unknown, fixture('exit', -1), fixture('exit', 1)]);
  for (const [version, action] of ['exit', 'entry', 'exit'].entries()) {
    await manager.post(scans + '/' + corrected.scan.id + '/adjustments').set('Idempotency-Key', randomUUID()).send({
      location_id: office, person_code: job.personCodeSnapshot, expected_version: version, action, reason: 'Synthetic review',
    }).expect(201);
  }

  const query = async (agent, params) => (await agent.get(scans).query(params).expect(200)).body;
  const all = (await query(operator, range)).items;
  assert.equal(all.length, 4);
  assert.equal(all.find(row => row.scan_event_id === canceled.scan.id).effective_action, null);
  assert.equal(all.find(row => row.scan_event_id === unknown.scan.id).effective_action, 'unknown');
  const expected = all.filter(row => row.effective_action === 'exit').map(row => row.scan_event_id);
  assert.deepEqual(expected, [originalExit.scan.id, corrected.scan.id].sort().reverse());
  assert.deepEqual((await query(operator, { ...range, action: 'entry' })).items, []);
  const page = await query(operator, { ...filtered, limit: 1 });
  assert.ok(page.next_cursor);
  const next = await query(operator, { ...filtered, limit: 1, cursor: page.next_cursor });
  assert.equal(next.next_cursor, null);
  assert.deepEqual([...page.items, ...next.items].map(row => row.scan_event_id), expected);
  for (const row of [...page.items, ...next.items]) {
    assert.deepEqual(row.same_action_warning, all.find(item => item.scan_event_id === row.scan_event_id).same_action_warning);
  }
  await operator.get(scans).query({ ...filtered, location_id: school }).expect(404);
  await otherManager.get(scans).query(filtered).expect(404);
  const allLocations = { ...filtered };
  delete allLocations.location_id;
  assert.deepEqual((await query(otherManager, allLocations)).items, []);
  assert.deepEqual((await query(operator, allLocations)).items.map(row => row.scan_event_id), expected);
  const operatorSites = (await query(operator, { action: 'exit' })).items.map(row => row.location_id);
  assert.deepEqual([...new Set(operatorSites)], [office]);
  const managerSites = (await query(manager, { action: 'exit' })).items.map(row => row.location_id);
  assert.ok(managerSites.includes(school));
  assert.ok(managerSites.every(site => site === school || site === office));
  const badCursor = Buffer.from(JSON.stringify({ created_at: instant, id: 'bad-id' })).toString('base64url');
  assert.equal((await operator.get(scans).query({ ...filtered, cursor: badCursor }).expect(400)).body.code, 'INVALID_CURSOR');
  for (const path of [scans, ...exports]) {
    for (const action of ['unknown', '', 'all', ['exit', 'entry']]) {
      await manager.get(path).query({ ...range, action }).expect(400);
    }
  }

  const csv = async (agent, path, params) => (await agent.get(path).query(params).expect(200)).text.split('\r\n');
  for (const path of exports) {
    await operator.get(path).query(filtered).expect(403);
    await otherManager.get(path).query(filtered).expect(404);
    assert.equal((await csv(otherManager, path, allLocations)).length, 1);
    const baseline = await csv(manager, path, range);
    const hits = await csv(manager, path, filtered);
    assert.equal(baseline.length, 5);
    const matches = baseline.slice(1).filter(line => [originalExit, corrected].some(row => line.includes(row.mail.id)));
    assert.equal(matches.length, 2);
    assert.deepEqual(hits, [baseline[0], ...matches]);
    const changed = hits.find(line => line.includes(corrected.mail.id));
    if (path === exports[0]) {
      assert.match(changed, /"entry","person_action_code"/);
      assert.ok(changed.endsWith(',"exit"'));
    } else {
      assert.ok(changed.includes('"' + job.personCodeSnapshot + '","entry",'));
    }
    assert.deepEqual(await csv(manager, path, { ...range, action: 'entry' }), [baseline[0]]);
  }

  // 5,000 newer nonmatches must not consume either export's 5,000-row allowance.
  const filler = Array.from({ length: 5000 }, () => fixture('entry', 2));
  await save(filler);
  const wider = { ...filtered, created_to: new Date(boundary.getTime() + 2).toISOString() };
  for (const path of exports) {
    const lines = await csv(manager, path, wider);
    assert.equal(lines.length, 4);
    assert.ok(lines.some(line => line.includes(corrected.mail.id)));
    const entryLines = await csv(manager, path, { ...wider, action: 'entry' });
    assert.equal(entryLines.length, 5001);
    assert.ok(entryLines.slice(1).every(line => line.includes('"entry"')));
  }
  // Mail date/status belong to the job even when the associated device has another timestamp.
  await db.mailJob.update({ where: { id: corrected.mail.id }, data: { createdAt: new Date(boundary.getTime() - 1) } });
  assert.ok((await csv(manager, exports[0], filtered)).some(line => line.includes(corrected.mail.id)));
  assert.ok(!(await csv(manager, exports[1], filtered)).some(line => line.includes(corrected.mail.id)));
  assert.equal(await db.mailDeliveryAttempt.count(), 0);
  console.log('PG16 Asia/Tokyo: tied cursor, both CSV boundaries and pre-limit matching passed.');
}
