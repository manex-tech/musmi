export interface Head {
  frames: number;
  classes: number;
  values: Float32Array;
}

export const feedbackHeads = ["log_probs", "inter1_log_probs", "timing_log_probs", "attr_qalqalah", "gem"] as const;
export type FeedbackHeads = Record<(typeof feedbackHeads)[number], Head>;
type MaddClass = "fixed2" | "muttasil" | "free" | "lazim";
export interface FeedbackInput {
  units: number[];
  words: number[];
  lengthening: {unit: number; class: MaddClass; scoring: number[]}[];
  geminate: number[];
}
type Thresholds = Record<string, number>;
type Cuts = {"2|4": number; "4|6": number; status?: string};
interface AttributeCalibration {
  status: string;
  tau: number;
  preset_tau?: Thresholds;
}
interface Context {
  fusion: {a: Thresholds; clip: [number, number]};
  sites: Record<string, {status: string; thresholds: Thresholds}>;
  word?: {status: string; floor: number; presets: Record<string, {tau: number}>};
  madd?: {status: string; min_short_vowels: number; cuts: Record<string, Cuts>; preset_cuts?: Record<string, Record<string, Cuts>>};
  qalqalah?: AttributeCalibration;
  gemination?: AttributeCalibration;
}
export interface Calibration {
  classes: string[];
  contexts: Record<string, Context>;
}

const impossible = -Infinity;
const consonant = (id: number) => id >= 2 && id <= 29;
const vowel = (id: number) => id >= 31 && id <= 36;
const short = (id: number) => id >= 31 && id <= 33;

function logAdd(a: number, b: number) {
  if (a === impossible) return b;
  if (b === impossible) return a;
  return Math.max(a,b) + Math.log1p(Math.exp(-Math.abs(a-b)));
}

function emission(head: Head, frame: number, token: number) {
  return head.values[frame * head.classes + token];
}

function ctc(head: Head, units: number[], foldBar: boolean) {
  // Cache all unedited prefixes and suffixes. Each alternative then runs only its edited window.
  const states = [0, ...units.flatMap(id => [id, 0])];
  const width = states.length;
  const {frames} = head;
  const forward = new Float64Array(frames * width).fill(impossible);
  const backward = new Float64Array(frames * width).fill(impossible);
  const emit = (frame: number, token: number) => foldBar && token === 0
    ? logAdd(emission(head, frame, 0), emission(head, frame, 1))
    : emission(head, frame, token);
  const skips = (from: number, to: number) => from !== 0 && to !== 0 && from !== to;
  forward[0] = emit(0, 0);
  forward[1] = emit(0, units[0]);
  for (let t = 1; t < frames; t++) {
    const row = t * width;
    for (let s = 0; s < width; s++) {
      let n = forward[row - width + s];
      if (s > 0) n = logAdd(n, forward[row - width + s - 1]);
      if (s > 1 && skips(states[s - 2], states[s])) n = logAdd(n, forward[row - width + s - 2]);
      forward[row + s] = n + emit(t, states[s]);
    }
  }
  const last = (frames - 1) * width;
  backward[last + width - 1] = emit(frames - 1, 0);
  backward[last + width - 2] = emit(frames - 1, units[units.length - 1]);
  for (let t = frames - 2; t >= 0; t--) {
    const row = t * width;
    for (let s = width - 1; s >= 0; s--) {
      let n = backward[row + width + s];
      if (s + 1 < width) n = logAdd(n, backward[row + width + s + 1]);
      if (s + 2 < width && skips(states[s], states[s + 2])) n = logAdd(n, backward[row + width + s + 2]);
      backward[row + s] = n + emit(t, states[s]);
    }
  }
  const expected = logAdd(forward[last + width - 1], forward[last + width - 2]);

  return (i: number, replacement: number[]) => {
    const window = [0, ...replacement.flatMap(id => [id,0])];
    const end = window.length - 1;
    // Join at unchanged tokens and count each path when it first enters the suffix.
    const prefix = i * 2 - 1;
    const suffix = i * 2 + 3;
    let prev = new Float64Array(window.length).fill(impossible);
    let next = new Float64Array(window.length).fill(impossible);
    let total = impossible;
    if (prefix < 0) {
      prev[0] = emit(0, 0);
      if (end) prev[1] = emit(0, window[1]);
      else if (suffix < width) total = backward[suffix];
    }
    for (let t = 1; t < frames; t++) {
      const before = (t - 1) * width;
      const after = t * width;
      const enter = prefix < 0 ? impossible : forward[before + prefix];
      if (suffix < width) {
        let exit = prev[end];
        if (end && skips(window[end - 1], states[suffix])) exit = logAdd(exit, prev[end - 1]);
        if (!end && prefix >= 0 && skips(states[prefix], states[suffix])) exit = logAdd(exit, enter);
        total = logAdd(total, exit + backward[after + suffix]);
      }
      for (let s = 0; s <= end; s++) {
        let value = prev[s];
        if (s === 0) value = logAdd(value, enter);
        else value = logAdd(value, prev[s - 1]);
        if (s === 1 && prefix >= 0 && skips(states[prefix], window[s])) value = logAdd(value, enter);
        if (s > 1 && skips(window[s - 2], window[s])) value = logAdd(value, prev[s - 2]);
        next[s] = value + emit(t, window[s]);
      }
      [prev,next] = [next,prev];
    }
    if (suffix >= width) total = logAdd(prev[end], end ? prev[end - 1] : prefix >= 0 ? forward[last + prefix] : impossible);
    return total - expected;
  };
}

function timingSpans(head: Head, path: number[], words: number[]) {
  const chain = [0];
  const positions: number[] = [];
  for (let i = 0; i < path.length; i++) {
    if (i > 0 && words[i] !== words[i - 1]) chain.push(0);
    positions.push(chain.length);
    chain.push(path[i]);
  }
  chain.push(0);
  const width = chain.length;
  const prevSteps = new Uint8Array(head.frames * width);
  let prev = new Float64Array(width).fill(impossible);
  let next = new Float64Array(width);
  prev[0] = emission(head,0,0);
  prev[1] = emission(head,0,chain[1]);
  for (let t = 1; t < head.frames; t++) {
    for (let s = 0; s < width; s++) {
      let best = prev[s];
      let step = 0;
      if (s > 0 && prev[s-1] > best) { best = prev[s-1]; step = 1; }
      if (s > 1 && chain[s-1] === 0 && prev[s-2] > best) { best = prev[s-2]; step = 2; }
      next[s] = best + emission(head,t,chain[s]);
      prevSteps[t * width + s] = step;
    }
    [prev,next] = [next,prev];
  }
  let state = prev[width-1] >= prev[width-2] ? width-1 : width-2;
  if (prev[state] === impossible) return null;
  const first = new Int32Array(width).fill(-1);
  const end = new Int32Array(width).fill(-1);
  for (let t = head.frames - 1; t >= 0; t--) {
    if (end[state] < 0) end[state] = t+1;
    first[state] = t;
    state -= prevSteps[t * width + state];
  }
  return positions.map((s,i) => [i,first[s],end[s]]);
}

interface Edit {
  kind: "sub" | "del" | "ins";
  id?: number;
  index: number;
  cls: string;
  llrA: number;
  llrB: number;
  fused: number;
}

function edited(window: number[], offset: number, edit: Edit) {
  const changed = window.slice();
  if (edit.kind === "del") changed.splice(offset, 1);
  else if (edit.kind === "ins") changed.splice(offset + 1, 0, edit.id!);
  else changed[offset] = edit.id!;
  return changed;
}

function meanAttribute(head: Head, start: number, end: number, classes: number[]) {
  const stop = Math.min(end,head.frames);
  if (start < 0 || start >= stop) return null;
  let sum = 0;
  for (let i = start; i < stop; i++) {
    for (const cls of classes) sum += emission(head,i,cls);
  }
  return sum / (stop-start);
}

export function evaluateFeedback(
  heads: FeedbackHeads, calibration: Calibration, context: string, input: FeedbackInput,
  preset = "strict", wordPreset = preset, optIn: string[] = [],
) {
  const rules = calibration.contexts[context];
  const path: number[] = [];
  const pathWord: number[] = [];
  input.units.forEach((id,i) => {
    if (id !== 1) {path.push(id);pathWord.push(input.words[i]);}
  });
  if (!rules?.fusion || !path.length || Object.values(heads).some(h => !h.frames)) return null;
  const spans = timingSpans(heads.timing_log_probs,path,pathWord);
  if (!spans) return null;
  const likelihoodA = ctc(heads.log_probs,path,false);
  const likelihoodB = ctc(heads.inter1_log_probs,path,true);
  const [min,max] = rules.fusion.clip;
  const clip = (value: number) => Math.max(min,Math.min(max,Number.isNaN(value) ? min : value));
  const shows = (status: string | undefined, name: string) => status === "validated"
    || ((status === "experimental" || status === "unverified") && optIn.includes(name));

  const edits = path.map((id,index) => {
    const substitutions: Edit[] = [];
    const score = (kind: Edit["kind"], cls: string, replacement: number[], replacementId?: number): Edit => {
      const llrA = likelihoodA(index,replacement);
      const llrB = likelihoodB(index,replacement);
      const a = rules.fusion.a[cls] ?? rules.fusion.a.default;
      const fused = a === 1 ? llrA : a === 0 ? llrB : a*llrA + (1-a)*llrB;
      return {kind,id:replacementId,index,cls,llrA:clip(llrA),llrB:clip(llrB),fused:clip(fused)};
    };
    const isVowel = vowel(id);
    if (!(isVowel || (id >= 2 && id <= 30))) return {substitutions, insertions: []};
    for (let alt = isVowel ? 31 : 2; alt <= (isVowel ? 36 : 30); alt++) {
      if (alt === id) continue;
      const cls = !isVowel ? "cons_sub" : alt === id+3 && short(id) ? "short_to_long"
        : alt === id-3 && !short(id) ? "long_to_short" : "vowel_sub";
      substitutions.push(score("sub",cls,[alt],alt));
    }
    substitutions.push(score("del",isVowel ? "vowel_del" : "cons_del",[]));
    const insertions: Edit[] = [];
    if (!isVowel && (!vowel(path[index+1]) || pathWord[index] !== pathWord[index+1])) {
      for (let alt=31; alt<=36; alt++) insertions.push(score("ins","vowel_ins",[id,alt],alt));
    }
    return {substitutions,insertions};
  });

  const sites = path.flatMap((id,i) => {
    if (!consonant(id)) return [];
    const window = path.slice(i, i+(vowel(path[i+1]) ? 2 : 1));
    const candidates = window.length === 2
      ? [...edits[i].substitutions,...edits[i+1].substitutions]
      : [...edits[i].substitutions,...edits[i].insertions];
    const best: Record<string, Edit> = {};
    for (const edit of candidates) {
      if (!best[edit.cls] || edit.fused > best[edit.cls].fused) best[edit.cls] = edit;
    }
    const flagged = calibration.classes.filter(cls => shows(rules.sites[cls]?.status,cls)
      && best[cls]?.fused > rules.sites[cls]?.thresholds[preset]);
    const winner = flagged.reduce<string|null>((top,cls) => !top || best[cls].fused > best[top].fused ? cls : top,null);
    return [{i,word:pathWord[i],window,best,flagged,winner}];
  });

  const words = [];
  if (rules.word) {
    for (let i = 0; i < path.length;) {
      let end = i+1;
      while (pathWord[end] === pathWord[i]) end++;
      let best: Edit | null = null;
      for (let j = i; j < end; j++) {
        for (const edit of [...edits[j].substitutions,...edits[j].insertions]) {
          if (end-i === 1 && edit.kind === "del") continue;
          if (!best || edit.fused > best.fused) best = edit;
        }
      }
      const tau = rules.word.presets[wordPreset]?.tau;
      words.push({word:pathWord[i], best, start:i, flagged:!!best && shows(rules.word.status,"word")
        && Number.isFinite(tau) && best.fused >= Math.max(tau,rules.word.floor)});
      i=end;
    }
  }

  const lengths = path.flatMap((id,i) => short(id) ? [spans[i][2]-spans[i][1]] : []).sort((a,b)=>a-b);
  const half = Math.floor(lengths.length/2);
  const median = rules.madd && lengths.length >= rules.madd.min_short_vowels
    ? (lengths[half]+lengths[Math.floor((lengths.length-1)/2)])/2 : null;
  const madd = path.flatMap((id,i) => {
    if (id < 34 || id > 36 || !rules.madd) return [];
    const entry = input.lengthening.find(x=>x.unit===i);
    const aared = i === path.length-2 && pathWord[i] === pathWord[i+1] && consonant(path[i+1]) && (!entry || entry.class === "fixed2");
    if (!entry && !aared) return [];
    const cls = aared ? "free" : entry!.class;
    const scoring = aared ? [2,4,6] : entry!.scoring;
    const presets = rules.madd.preset_cuts?.[preset];
    const cuts = presets?.[cls] ?? rules.madd.cuts[cls] ?? presets?.free ?? rules.madd.cuts.free;
    const ratio = median && spans[i][1] >= 0 ? (spans[i][2]-spans[i][1])/median : null;
    const count = ratio === null || !cuts ? null : ratio < cuts["2|4"] ? 2 : ratio < Math.max(cuts["2|4"],cuts["4|6"]) ? 4 : 6;
    const flagged = count !== null && !scoring.includes(count) && shows(rules.madd.status,"madd")
      && (cls !== "lazim" || shows(rules.madd.cuts.lazim?.status,"lazim"));
    return [{i,cls,scoring,aared,ratio,count,flagged}];
  });

  const attributeFlag = (value: number|null, rule: AttributeCalibration|undefined, name: string) => value !== null
    && !!rule && shows(rule.status,name) && value < (rule.preset_tau?.[preset] ?? rule.tau);
  const qalqalah = path.flatMap((id,i) => {
    if (![3,6,9,17,22].includes(id) || vowel(path[i+1])) return [];
    const end = spans[i][2];
    const value = end < 0 ? null : meanAttribute(heads.attr_qalqalah,end+2,end+14,[1,2]);
    return [{i,value,flagged:attributeFlag(value,rules.qalqalah,"qalqalah")}];
  });
  const gemination = input.geminate.map(i => {
    const [,start,end] = spans[i];
    const value = meanAttribute(heads.gem,start,Math.max(start+1,end),[1]);
    return {i,value,flagged:attributeFlag(value,rules.gemination,"gemination")};
  });
  const hasReading = sites.some(site => Object.keys(site.best).some(cls => shows(rules.sites[cls]?.status,cls)
    && Number.isFinite(rules.sites[cls]?.thresholds[preset])))
    || words.some(word => word.best && shows(rules.word?.status,"word") && Number.isFinite(rules.word?.presets[wordPreset]?.tau))
    || madd.some(item => item.count !== null && shows(rules.madd?.status,"madd")
      && (item.cls !== "lazim" || shows(rules.madd?.cuts.lazim?.status,"lazim")))
    || qalqalah.some(item => item.value !== null && shows(rules.qalqalah?.status,"qalqalah"))
    || gemination.some(item => item.value !== null && shows(rules.gemination?.status,"gemination"));
  return {path,pathWord,sites,words,spans,median,madd,qalqalah,gemination,hasReading};
}

export { edited };
