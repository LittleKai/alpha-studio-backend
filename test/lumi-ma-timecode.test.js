import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const exp = require('../server/utils/lumiProExporters.cjs');

test('MA-TC-01: null/empty-string/boolean optional numeric fields do not coerce to 0', () => {
  const xmlOriginNull = exp.buildMaTimecodeXml(
    [{ timeSec: 10, name: 'C1' }],
    { fps: 30, originFrames: null, offsetSec: 60 }
  );
  assert.match(xmlOriginNull, /time="2100"/, 'originFrames: null must fall back to offsetSec * carrierFps');

  const xmlCueNulls = exp.buildMaTimecodeXml(
    [
      { frame: null, timeSec: 10, name: 'NullFrame' },
      { frame: '', relFrame: 300, name: 'EmptyFrame' },
      { relFrame: null, timeSec: 20, name: 'NullRel' }
    ],
    { fps: 30 }
  );
  const times = [...xmlCueNulls.matchAll(/<Event\b[^>]*\btime="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(times, [300, 300, 600]);

  const xmlOrigin108k = exp.buildMaTimecodeXml(
    [{ timeSec: 10, cmd: 'A' }, { timeSec: 20, cmd: 'B' }, { timeSec: 40, cmd: 'C' }],
    { fps: 30, offsetSec: 3600, lengthSec: 60 }
  );
  const cutNullOrigin = exp.cutMaTimecodeXml(xmlOrigin108k, {
    originFrames: null,
    cutStartFrames: 108500,
    cutEndFrames: 108700
  });
  assert.equal(cutNullOrigin.cutSpanFrames, 200);
  assert.equal(cutNullOrigin.removedCount, 1);
  assert.equal(cutNullOrigin.shiftedCount, 1);
});

test('MA-TC-02: cutMaTimecodeXml auto-origin handles 0 < origin < origLen and pre-origin cuts safely', () => {
  const xmlSmallOrigin = exp.buildMaTimecodeXml(
    [{ timeSec: 0, cmd: 'S' }, { timeSec: 40, cmd: 'M' }, { timeSec: 55, cmd: 'E' }],
    { fps: 30, offsetSec: 30, lengthSec: 60 }
  );
  const cutMid = exp.cutMaTimecodeXml(xmlSmallOrigin, { cutStartFrames: 2000, cutEndFrames: 2400 });
  assert.equal(cutMid.cutSpanFrames, 400);
  assert.equal(cutMid.removedCount, 1);
  assert.equal(cutMid.shiftedCount, 1);
  assert.match(cutMid.xml, /\blength="1400"/);
  assert.match(cutMid.xml, /time="2150"/);

  const xmlHighOrigin = exp.buildMaTimecodeXml(
    [{ timeSec: 10, cmd: 'A' }, { timeSec: 30, cmd: 'B' }, { timeSec: 200, cmd: 'C' }],
    { fps: 30, offsetSec: 3600, lengthSec: 300 }
  );
  for (const [cutStartFrames, cutEndFrames] of [
    [0, 1000],
    [50000, 50100],
    [105000, 108000]
  ]) {
    const noop = exp.cutMaTimecodeXml(xmlHighOrigin, { cutStartFrames, cutEndFrames });
    assert.equal(noop.cutSpanFrames, 0);
    assert.equal(noop.removedCount, 0);
    assert.equal(noop.shiftedCount, 0);
    assert.match(noop.xml, /\blength="9000"/);
  }

  const zeroOriginXml = exp.buildMaTimecodeXml(
    [{ timeSec: 1, cmd: 'A' }, { timeSec: 6, cmd: 'B' }],
    { fps: 30, lengthSec: 10 }
  );
  const oor = exp.cutMaTimecodeXml(zeroOriginXml, { cutStartFrames: 400, cutEndFrames: 460 });
  assert.equal(oor.cutSpanFrames, 0);
  const tail = exp.cutMaTimecodeXml(zeroOriginXml, { cutStartFrames: 250, cutEndFrames: 400 });
  assert.equal(tail.cutSpanFrames, 50);
  assert.match(tail.xml, /\blength="250"/);
});

test('MA-TC-03: buildMaTimecodeXml computes totalFrames from frame/relFrame cues and guards NaN timeSec', () => {
  const xmlRel = exp.buildMaTimecodeXml(
    [{ relFrame: 300, cmd: 'A' }, { relFrame: 900, cmd: 'B' }],
    { fps: 30 }
  );
  assert.match(xmlRel, /\blength="1050"/);
  const cutRel = exp.cutMaTimecodeXml(xmlRel, { cutStartFrames: 250, cutEndFrames: 350 });
  assert.equal(cutRel.cutSpanFrames, 100);
  assert.equal(cutRel.removedCount, 1);
  assert.equal(cutRel.shiftedCount, 1);
  assert.match(cutRel.xml, /time="800"/);

  const xmlBad = exp.buildMaTimecodeXml([{ timeSec: 'bad', cmd: 'A' }], { fps: 30 });
  assert.match(xmlBad, /\blength="150"/);
  assert.match(xmlBad, /<Event\b[^>]*\btime="0"/);
  assert.doesNotMatch(xmlBad, /NaN/);
});

test('MA-TC-04: cutMaTimecodeXml ignores non-finite cut bounds without emitting length="NaN"', () => {
  const xml = exp.buildMaTimecodeXml([{ timeSec: 10, cmd: 'A' }], { fps: 30, lengthSec: 60 });
  for (const opts of [
    { cutStartFrames: 100, cutEndFrames: 'invalid' },
    { cutStartFrames: Number.NaN, cutEndFrames: 200 }
  ]) {
    const res = exp.cutMaTimecodeXml(xml, opts);
    assert.equal(res.cutSpanFrames, 0);
    assert.equal(res.removedCount, 0);
    assert.equal(res.shiftedCount, 0);
    assert.match(res.xml, /\blength="1800"/);
    assert.doesNotMatch(res.xml, /NaN/);
  }
});

test('MA-TC-05: cutMaTimecodeXml handles self-closing <SubTrack /> without skipping events or swallowing tracks', () => {
  const selfClosingOnly = '<MA><Timecode index="0" length="1000"><Track index="0"><SubTrack index="0" /><Event index="0" time="100" /><Event index="1" time="500" /></Track></Timecode></MA>';
  const res1 = exp.cutMaTimecodeXml(selfClosingOnly, { cutStartFrames: 50, cutEndFrames: 200 });
  assert.equal(res1.cutSpanFrames, 150);
  assert.equal(res1.removedCount, 1);
  assert.equal(res1.shiftedCount, 1);
  assert.match(res1.xml, /\blength="850"/);
  assert.match(res1.xml, /<Event index="0" time="350"/);

  const mixedTracks = '<MA><Timecode index="0" length="1000"><Track index="0"><SubTrack index="0" /></Track><Track index="1"><SubTrack index="0"><Event index="0" time="100" command="A" /><Event index="1" time="500" command="B" /></SubTrack></Track></Timecode></MA>';
  const res2 = exp.cutMaTimecodeXml(mixedTracks, { cutStartFrames: 50, cutEndFrames: 200 });
  assert.equal(res2.removedCount, 1);
  assert.equal(res2.shiftedCount, 1);
  assert.match(res2.xml, /<Track index="0"><SubTrack index="0" \/><\/Track>/);
  assert.match(res2.xml, /<Track index="1"><SubTrack index="0"><Event index="0" time="350" command="B" \/><\/SubTrack><\/Track>/);
});

test('MA-TC-06: 59.94/50/60fps carrier scaling stays consistent between frame and timeSec cues', () => {
  const xml5994 = exp.buildMaTimecodeXml(
    [{ frame: 5994, cmd: 'ByFrame' }, { timeSec: 100, cmd: 'ByTimeSec' }],
    { fps: 59.94 }
  );
  assert.match(xml5994, /frame_readout="30fps"/);
  const times = [...xml5994.matchAll(/<Event\b[^>]*\btime="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(times, [2997, 2997]);

  const xml50 = exp.buildMaTimecodeXml(
    [{ frame: 50, cmd: 'F50' }, { timeSec: 1, cmd: 'T50' }],
    { fps: 50, lengthSec: 2 }
  );
  assert.match(xml50, /frame_readout="25fps"/);
  assert.match(xml50, /\blength="50"/);
  assert.deepEqual([...xml50.matchAll(/<Event\b[^>]*\btime="(\d+)"/g)].map((m) => Number(m[1])), [25, 25]);

  const xml60 = exp.buildMaTimecodeXml(
    [{ relFrame: 60, cmd: 'R60' }],
    { fps: 60, originFrames: 120, lengthSec: 2 }
  );
  assert.match(xml60, /frame_readout="30fps"/);
  assert.match(xml60, /\blength="60"/);
  assert.match(xml60, /<Event\b[^>]*\btime="90"/);
});

test('MA-TC-07: cutMaTimecodeXml ignores index= inside command attr and avoids duplicate index on timeless events', () => {
  const cmdWithIndex = '<MA><Timecode index="0" length="1000"><Track index="0"><SubTrack index="0"><Event time="500" command="SetVar $index=1" /></SubTrack></Track></Timecode></MA>';
  const res1 = exp.cutMaTimecodeXml(cmdWithIndex, { cutStartFrames: 50, cutEndFrames: 150 });
  assert.match(res1.xml, /<Event\s+index="0"\s+time="400"\s+command="SetVar \$index=1"\s*\/>/);

  const timelessThenTimed = '<MA><Timecode index="0" length="1000"><Track index="0"><SubTrack index="0"><Event index="0" command="Marker" /><Event index="1" time="500" command="Go" /></SubTrack></Track></Timecode></MA>';
  const res2 = exp.cutMaTimecodeXml(timelessThenTimed, { cutStartFrames: 50, cutEndFrames: 150 });
  const indices = [...res2.xml.matchAll(/<Event\b[^>]*\bindex="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(indices, [0, 1]);
});

test('MA-TC-09 & MA-TC-10: CSV injection/clamping, track Off-before-Go sorting, and MA2/MA3 package naming', () => {
  const csv = exp.buildExecutorMapCsv([
    { trackId: '=CMD()', trackName: 'A,B', executorId: '1.1', cueCount: Infinity, firstCueName: '\t+1', lastCueName: '-bad', safetyClass: '@pyro' },
    { trackId: 't2', trackName: 'Main', executorId: '1.2', cueCount: -5, firstCueName: 'C1', lastCueName: 'C2' }
  ]);
  const rows = csv.split('\r\n');
  assert.equal(rows[0], 'TrackId,TrackName,ExecutorId,CueCount,FirstCueName,LastCueName,SafetyClass');
  assert.equal(rows[1], "'=CMD(),\"A,B\",1.1,0,'\t+1,'-bad,'@pyro");
  assert.equal(rows[2], 't2,Main,1.2,0,C1,C2,lighting');

  const multiTrackXml = exp.buildMaTimecodeXml([
    { trackId: 't1', trackName: 'Wash', timeSec: 5, cmd: 'Goto Cue 2' },
    { trackId: 't1', trackName: 'Wash', timeSec: 5, cmd: 'Off Executor 1.1' }
  ], { fps: 30 });
  const cmds = [...multiTrackXml.matchAll(/command="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cmds, ['Off Executor 1.1', 'Goto Cue 2']);

  const pkgOpts = {
    cues: [{ trackId: 't1', trackName: 'Wash', timeSec: 1, cmd: 'Go' }],
    executorMapRows: [{ trackId: 't1', trackName: 'Wash', executorId: '1.1', cueCount: 1 }]
  };
  const ma2Pkg = exp.exportGrandMaPackage([], { ...pkgOpts, version: 'ma2' });
  const ma3Pkg = exp.exportGrandMaPackage([], { ...pkgOpts, version: 'ma3' });
  assert.ok(Buffer.from(ma2Pkg.zipBytes).toString('latin1').includes('ALPHA_MA2_Executor_Map.csv'));
  assert.ok(Buffer.from(ma3Pkg.zipBytes).toString('latin1').includes('ALPHA_MA3_Executor_Map.csv'));
  assert.ok(!Buffer.from(ma3Pkg.zipBytes).toString('latin1').includes('ALPHA_MA2_Executor_Map.csv'));
});
