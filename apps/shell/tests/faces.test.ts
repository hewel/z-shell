import { expect, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCanvasBuffer } from "@hewel/zgui";
import { buildShellApplication } from "@z-shell/composer";
import { resolveBentoSafeInset } from "../src/bento/grid.ts";
import {
  createMockClockTime,
  createMockFaceAppearance,
  createMockTelemetryReadout,
} from "../src/faces/mocks.ts";
import { analogAngles, drawDial, drawTelemetry } from "../src/faces/nothing/canvas.ts";
import { makeMonitor, makeSolidPngBytes, writePreviewScenario } from "./fixture-builder.ts";
import {
  createPreviewWorkspace,
  createVirtualTimeline,
  expectCleanPreview,
  hasText,
  previewTest,
  readCapture,
  repoRoot,
  runPreview,
  shellDir,
  treeNode,
} from "./preview-harness.ts";

test("wide circles retain the same vertical safe area as square tiles", () => {
  expect(resolveBentoSafeInset("circle", 400, 64)).toBe(resolveBentoSafeInset("circle", 64, 64));
});
test("faces cannot reach shell state or generic command dispatch; lock has no registry dependency", () => {
  const cwd = join(shellDir, "src/faces");
  for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd })) {
    const source = readFileSync(join(cwd, file), "utf8");
    expect(source, file).not.toMatch(
      /(?:["'/]store(?:\.ts)?["']|\b(?:useShellStore|invokePublic|invokeHost|\w+Snapshot)\b)/,
    );
    if (file.startsWith("lock/"))
      expect(source, file).not.toMatch(/registry|renderFaceSafely|resolveFace/);
  }
});
test("analog hands interpolate across noon, and binary charts encode real samples", () => {
  expect(analogAngles({ hours: 23, minutes: 30, seconds: 15 })).toEqual({
    hour: 345,
    minute: 180,
    second: 90,
  });
  expect(analogAngles({ ...createMockClockTime(), hours: 12, minutes: 0 }).hour).toBe(0);
  const ink = createMockFaceAppearance().polarity.canvas;
  const buffer = createCanvasBuffer();
  drawDial(buffer, 180, ink);
  expect(buffer.shapeCount).toBe(60);
  buffer.reset();
  drawTelemetry(buffer, 160, 90, ink, createMockTelemetryReadout().history);
  const bytes = buffer.finish();
  expect(String.fromCharCode(...bytes.subarray(0, 4))).toBe("ZCV1");
  expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)).toBeGreaterThan(12);
  expect(Buffer.from(bytes).includes(Buffer.from([215, 25, 33, 255]))).toBe(true);
});

const entry = `
import {LayerSurface,renderShell,createSignal,Button} from '@hewel/zgui';
import {BentoTile} from './bento/BentoTile.tsx';
import {createMockFaceBox,createMockFaceAppearance,createMockClockProps,createMockControlTileProps,createMockWeatherReadout,createMockTelemetryReadout,createMockCalendarReadout,createMockBatteryReadout,createMockMediaProps,createMockStickerReadout,TrustedLockClock,TrustedLockWidgets,renderFaceSafely,resolveFace,type ReadoutDataV1,type FaceBoxV1,type FaceSlot,type FacePropsMap} from './faces/index.ts';
import type {LockClockFace} from './topics.ts';
import {listFaces} from './faces/registry.ts';
import {negotiateBentoSpan} from './bento/grid.ts';
function checkRegistry(){
 const faces=listFaces();
 if(faces.length!==12||faces.some(f=>resolveFace(f.slot,f.id)!==f))throw new Error('Unreachable face');
 if(resolveFace('clock','nothing:media-card').id!=='material:clock'||resolveFace('control.tile','unknown').id!=='material:control-tile'||resolveFace('media').id!=='material:media'||resolveFace('readout',null).id!=='material:readout')throw new Error('Invalid slot fallback');
 const spans=resolveFace('clock','nothing:dot-stack').supportedSpans;
 const fit=negotiateBentoSpan(spans,{w:2,h:2},1,2);
 if(fit?.w!==1||fit.h!==2||negotiateBentoSpan(spans,{w:2,h:2},1,1)!==null)throw new Error('Invalid face span');
}
function Preview(){
 checkRegistry();
 const box=createMockFaceBox(),appearance=createMockFaceAppearance(),clock=createMockClockProps({appearance,box});
 const [seconds,setSeconds]=createSignal(23);
 const live={...clock,get time(){return {...clock.time,seconds:seconds()}}};
 function tile<S extends FaceSlot>(slot:S,id:string,props:FacePropsMap[S],name=id){
 const polarity=props.appearance.dark?'ink':'paper';
 return <box testId={name}><BentoTile box={props.box} appearance={props.appearance.appearance} shape={props.box.shape} polarity={polarity}>{resolveFace(slot,id).render(props)}</BentoTile></box>;
 }
 function read(id:string,data:ReadoutDataV1,name=id,frame:FaceBoxV1=box){return tile('readout',id,{box:frame,appearance:createMockFaceAppearance('paper'),data},name)}
 function lock(face:LockClockFace){return <box testId={face} style={{width:'400px',height:'200px',justifyContent:'center'}}><TrustedLockClock {...live} box={{...box,width:400}} face={face}/></box>}
 const broken={...clock,time:{...clock.time,formattedTime:'09:42',get hours():number{throw new Error('broken clock')}}};
 function compactRow(unit:number,rows:number){
 const frame=createMockFaceBox(2,rows,'rounded',unit);
 const media=createMockMediaProps({box:frame,title:'A very long track title with no room to wrap'});
 return <row testId={'compact-'+unit+'-'+rows}>
 {tile('clock','nothing:dot-stack',{...clock,box:frame})}
 {read('nothing:serif-date',createMockCalendarReadout(),'date',frame)}
 {read('nothing:dot-telemetry',createMockTelemetryReadout(),'stats',frame)}
 {read('material:readout',createMockTelemetryReadout(),'summary',frame)}
 {tile('media','material:media',media)}
 {tile('media','nothing:media-card',media)}
 </row>;
 }
 return <LayerSurface name="faces" output="dp-1" layer="overlay" width={1200} height={1620} anchor={['top','left']} exclusiveZone={-1}>
 <column style={{width:'1200px',height:'1620px',backgroundColor:'var(--color-surface-container)',color:'var(--color-on-surface)'}}>
 <row>{tile('clock','nothing:analog',live)}{tile('clock','nothing:dot-stack',clock)}{tile('clock','nothing:modular-clock',clock)}{read('nothing:serif-date',createMockCalendarReadout())}{read('nothing:dot-telemetry',createMockTelemetryReadout())}{tile('media','nothing:media-card',createMockMediaProps())}</row>
 <row>{read('nothing:dot-telemetry',createMockBatteryReadout(),'battery')}{read('nothing:dot-telemetry',createMockWeatherReadout(),'weather')}{read('nothing:photo-sticker',createMockStickerReadout('assets/sticker.png'))}{tile('control.tile','nothing:bento-tile',createMockControlTileProps({box}))}{tile('clock','material:clock',clock)}{tile('media','material:media',createMockMediaProps())}</row>
 <row>{tile('control.tile','material:control-tile',createMockControlTileProps({box}))}{read('material:readout',createMockBatteryReadout())}{read('nothing:dot-telemetry',{kind:'weather.v1',status:'unavailable'},'offline')}<box style={{width:'200px',height:'200px'}}>{renderFaceSafely('clock','nothing:dot-stack',broken)}</box><column>
 {tile('control.tile','nothing:bento-tile',createMockControlTileProps(),'pill')}
 <row>{tile('control.tile','nothing:bento-tile',createMockControlTileProps({box:createMockFaceBox(1,1,'circle')}),'circle')}
 <Button testId="tick" onClick={()=>setSeconds(45)}><text>Tick</text></Button></row>
 </column>
 <column>
 {tile('media','nothing:media-card',createMockMediaProps({box:createMockFaceBox(2,1)}),'compact-media')}
 {read('nothing:photo-sticker',{...createMockStickerReadout('assets/sticker.png'),isCutout:false},'photo',createMockFaceBox(2,1))}
 </column></row>
 <row>{lock('minimal')}{lock('modular')}{lock('serif')}</row><row>{lock('dot')}{lock('analog')}{lock('stacked')}</row>
 <TrustedLockWidgets slots={['date','media']} time={clock.time} media={createMockMediaProps({title:'Lock track'})} weather={{kind:'weather.v1',status:'ready',condition:'Hidden weather'}}/>
 {compactRow(84,1)}{compactRow(84,2)}{compactRow(96,1)}{compactRow(96,2)}
 </column></LayerSurface>;
}
export const hostApiVersion=1;
export function mount(){return renderShell(()=><Preview/>)}
`;
previewTest(
  "native face gallery paints both kits, isolates a broken clock and updates trusted and desktop dials",
  async () => {
    const { workspace, out, cleanup } = createPreviewWorkspace("face-gallery-");
    try {
      const staged = join(workspace, "shell");
      mkdirSync(staged);
      for (const file of ["package.json", "tsconfig.json", "assets", "src", "preview"])
        cpSync(join(shellDir, file), join(staged, file), { recursive: true });
      symlinkSync(join(repoRoot, "node_modules"), join(staged, "node_modules"), "dir");
      const config = join(staged, "tsconfig.json");
      writeFileSync(
        config,
        JSON.stringify({
          ...JSON.parse(readFileSync(config, "utf8")),
          include: ["src/main.tsx", "src/*.d.ts"],
        }),
      );
      writeFileSync(
        join(staged, "assets/sticker.png"),
        Buffer.from(makeSolidPngBytes(80, 60, 28, 124, 240)),
      );
      writeFileSync(join(staged, "src/main.tsx"), entry);
      const { dist } = await buildShellApplication({ app: "shell", appDirectory: staged });
      const t = createVirtualTimeline();
      t.boot([makeMonitor("dp-1", "DP-1", 1440, 1700)]);
      t.capture("faces", "gallery", 100);
      t.click("faces", "tick");
      t.capture("faces", "updated", 100);
      const { fixture, scenario } = writePreviewScenario(workspace, "faces", {}, t.steps, {
        mutateFixture: (f) => {
          f.services.sockets.splice(0);
        },
      });
      expectCleanPreview(runPreview(dist, fixture, scenario, out), 2, 0);
      const first = readCapture(out, "faces", "gallery"),
        next = readCapture(out, "faces", "updated");
      for (const text of [
        "09:42",
        "UNAVAILABLE",
        "OVERCAST",
        "STUDIO",
        "Lock track · North Loop",
        "CPU 34%",
        "72%",
        "1010",
        "Daylight",
        "Wi-Fi",
      ])
        expect(hasText(first.tree, text), text).toBe(true);
      expect(hasText(first.tree, "Hidden weather")).toBe(false);
      for (const unit of [84, 96])
        for (const rows of [1, 2]) {
          const row = treeNode(first.tree, `compact-${unit}-${rows}`).boundsDevice!;
          const titles = first.tree.nodes.filter(
            (n) =>
              n.name?.startsWith("A very long track") &&
              n.boundsDevice &&
              n.boundsDevice.y >= row.y &&
              n.boundsDevice.y < row.y + row.height,
          );
          expect(titles).toHaveLength(2);
          const pauses = first.tree.nodes.filter(
            (n) =>
              n.name === "Pause" &&
              n.boundsDevice &&
              n.boundsDevice.y >= row.y &&
              n.boundsDevice.y < row.y + row.height,
          );
          expect(pauses).toHaveLength(2);
          for (const n of [...titles, ...pauses]) {
            const b = n.boundsDevice!;
            expect(b.y).toBeGreaterThan(row.y);
            expect(b.y + b.height).toBeLessThan(row.y + row.height);
          }
        }
      function signalX(cap: typeof first, id: string) {
        const b = treeNode(cap.tree, id).boundsDevice!;
        let sum = 0,
          count = 0;
        for (let y = Math.ceil(b.y); y < b.y + b.height; y++)
          for (let x = Math.ceil(b.x); x < b.x + b.width; x++) {
            const i = (y * cap.image.width + x) * 4,
              c = cap.image.data;
            if (c[i] === 215 && c[i + 1] === 25 && c[i + 2] === 33) {
              sum += x - b.x;
              count++;
            }
          }
        expect(count, id).toBeGreaterThan(4);
        return sum / count;
      }
      for (const id of ["nothing:analog", "analog"])
        expect(signalX(first, id) - signalX(next, id)).toBeGreaterThan(100);
      for (const id of [
        "nothing:dot-telemetry",
        "battery",
        "nothing:media-card",
        "nothing:serif-date",
      ])
        signalX(first, id);
    } finally {
      cleanup();
    }
  },
  30000,
);
