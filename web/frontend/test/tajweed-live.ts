import { TajweedClient } from "@quran-lab/tajweedformer";
import { edited, evaluateFeedback, feedbackHeads, type Calibration, type FeedbackHeads, type FeedbackInput } from "../src/feedback/engine";
import { readReference } from "../src/feedback/review";

interface LiveVector {
  id: string;
  context: string;
  clip: string;
  kind: string;
  ayah: [number, number];
  input: FeedbackInput;
  mutation?: {unit:number;from:number;to:number};
  calibration_changes?: Record<string,unknown>;
  opt_in?: string[];
  must_flag: {strict: [number,string][]};
  spans: number[][];
  sites: {i:number;classes: Record<string,{fused:number;alternative:number[]}>}[];
}

export async function runLiveVectors() {
  const client = await TajweedClient.create({key:import.meta.env.VITE_QURANLAB_KEY});
  const model = await client.model();
  const calibration = model.calibration;
  const reference = model.reference;
  if (!calibration || !reference) throw new Error("The served build has no calibration or reference.");
  const files: Record<string,string> = {
    "747b7b4cff040efbd46b2ef709f9344c35771b109a4ca1bee1e52b65a5bd991c":"4.0.0",
    "aa1680f3aadb1183d4cc79cb4820e0b4c7b6199356d3491f4e5d7a3452f9f1b1":"4.1.5",
  };
  const first = model.sampleClips[0];
  const coordinates = first?.name.match(/_(\d{3})(\d{3})/);
  if (!coordinates) throw new Error("No reference coordinates for the official sample.");
  const sampleInput = await readReference(reference, Number(coordinates[1]), Number(coordinates[2]));
  const file = files[calibration.sha256];
  const sample = await model.listen({from:first,context:model.defaultContext,backend:"cpu",pace:"fast",heads:[...feedbackHeads]});
  for await (const chunk of sample.chunks) {
    if (chunk.decoded.isFinal) break;
  }
  const sampleHeads = await sample.finish();
  const raw = Object.fromEntries(feedbackHeads.map(name=>[name,sampleHeads.get(name)])) as unknown as FeedbackHeads;
  if (Object.values(raw).some(head=>!head)) throw new Error("The official sample did not return every requested whole-take head.");
  if (!evaluateFeedback(raw,calibration.json as unknown as Calibration,model.defaultContext,sampleInput)) {
    throw new Error("The official sample did not produce a feedback result.");
  }
  if (!file) return {model:model.version, note:"No engine vectors for calibration " + calibration.sha256 + " yet.", sample:first.name};

  const response = await fetch("/test/fixtures/tajweed/" + file + ".json");
  if (!response.ok) throw new Error("Could not load live fixtures.");
  const {cases,tolerance} = await response.json() as {cases:LiveVector[];tolerance:{llr:number}};
  let compared = 0;
  const actualClips = new Set<string>();
  for (const context of new Set(cases.map(entry=>entry.context))) {
    for (const clip of model.sampleClips) {
      const matching = cases.filter(entry=>entry.context===context && entry.clip===clip.name);
      if (!matching.length) continue;
      actualClips.add(clip.name);
      const session = await model.listen({from:clip,context,backend:"cpu",pace:"fast",heads:[...feedbackHeads]});
      for await (const chunk of session.chunks) {
        if (chunk.decoded.isFinal) break;
      }
      const whole = await session.finish();
      const heads = Object.fromEntries(feedbackHeads.map(name=>[name,whole.get(name)])) as unknown as FeedbackHeads;
      for (const vector of matching) {
        const input = vector.kind === "probe" ? vector.input : await readReference(reference,...vector.ayah);
        if (vector.mutation && vector.kind !== "probe") {
          const {unit,from,to} = vector.mutation;
          let index = -1;
          const i = input.units.findIndex(id=>id!==1 && ++index===unit);
          if (input.units[i] !== from) throw new Error(vector.id+": unexpected reference token before mutation");
          input.units[i]=to;
          input.lengthening=input.lengthening.filter(entry=>entry.unit!==unit);
          input.geminate=input.geminate.filter(entry=>entry!==unit);
        }
        const cal = structuredClone(calibration.json) as Record<string,unknown>;
        for (const [path,value] of Object.entries(vector.calibration_changes ?? {})) {
          const parts = path.split(".");
          const field = parts.pop()!;
          const node = parts.reduce((obj,part)=>obj[part] as Record<string,unknown>,cal);
          if (value === null) delete node[field];
          else node[field]=value;
        }
        const result = evaluateFeedback(heads,cal as unknown as Calibration,context,input,"strict","strict",vector.opt_in);
        if (!result) throw new Error(vector.id+": no result");
        const flagged = result.sites.filter(site=>site.winner).map(site=>[site.i,site.winner]);
        if (JSON.stringify(flagged)!==JSON.stringify(vector.must_flag.strict) || JSON.stringify(result.spans)!==JSON.stringify(vector.spans)) {
          throw new Error(vector.id+": strict flags or timing differ");
        }
        for (const [i,site] of result.sites.entries()) {
          for (const [name,actual] of Object.entries(site.best)) {
            const expected = vector.sites[i].classes[name];
            if (!expected || Math.abs(actual.fused-expected.fused)>tolerance.llr
              || JSON.stringify(edited(site.window,actual.index-site.i,actual))!==JSON.stringify(expected.alternative)) {
              throw new Error(vector.id+": evidence differs at unit "+site.i+" ("+name+")");
            }
          }
        }
        compared++;
      }
    }
  }
  if (!compared) throw new Error("No official clip matched its published vectors.");
  return {model:model.version, calibration:calibration.sha256, compared, clips:actualClips.size};
}

export async function verifyAyahFollowing() {
  const { loadAyahIndex } = await import("../src/lib/ayah-follower");
  const { indexQuran } = await import("../src/lib/quran-words");
  const client = await TajweedClient.create({ key: import.meta.env.VITE_QURANLAB_KEY });
  const model = await client.model();
  const quran = indexQuran(await (await fetch("/quran.json")).json());
  const started = performance.now();
  const index = await loadAyahIndex(model, quran);
  if (!index) throw new Error("The SDK did not supply its Quran reference.");
  const indexedMs = Math.round(performance.now() - started);
  const results = [];
  for (const clip of model.sampleClips.filter(clip => clip.kind === "clean" || /_\d{6}$/.test(clip.name))) {
    const expected = clip.name.match(/_(\d{3})(\d{3})$/);
    if (!expected) continue;
    const session = await model.listen({ from: clip, backend: "cpu", pace: "fast" });
    let current;
    for await (const { decoded } of session.chunks) {
      const end = decoded.isFinal ? decoded.tokens.length : decoded.settled;
      current = index.match(decoded.tokens.slice(Math.max(0,end-48),end).map(token => token.id), current) ?? current;
    }
    if (current?.surah !== Number(expected[1]) || current?.ayah !== Number(expected[2])) {
      throw new Error("Unexpected position for " + clip.name + ": " + JSON.stringify(current));
    }
    results.push({clip: clip.name, surah: current.surah, ayah: current.ayah});
  }
  if (!results.length) throw new Error("No known official clips were available.");
  return { indexedMs, results };
}
