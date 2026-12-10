import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { edited, evaluateFeedback, type Calibration, type FeedbackHeads } from "../src/feedback/engine";

const fixtures = ["4.0.0", "4.1.5"];
for (const version of fixtures) {
  // The published fixture holds a heterogeneous set of calibration probes.
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/tajweed/" + version + ".json", import.meta.url), "utf8"));
  const cases = new Map<string, (typeof fixture.cases)[number]>(fixture.cases.map((entry: {id: string}) => [entry.id,entry]));
  describe("Quran Lab engine vectors " + version, () => {
    for (const vector of cases.values()) {
      const data = vector.heads ?? cases.get(vector.heads_from)?.heads;
      if (!data) continue;
      it(vector.id, () => {
        const heads = Object.fromEntries(Object.entries(data).map(([name, raw]) => {
          const {frames, classes, float32le_base64} = raw as {frames:number; classes:number; float32le_base64:string};
          const bytes = Buffer.from(float32le_base64, "base64");
          const values = Float32Array.from({length: frames * classes}, (_, i) => bytes.readFloatLE(i * 4));
          return [name, {frames,classes,values}];
        })) as FeedbackHeads;
        const calibration = typeof fixture.calibration === "string" ? JSON.parse(fixture.calibration) : structuredClone(fixture.calibration);
        for (const [path,value] of Object.entries(vector.calibration_changes ?? {})) {
          const parts = path.split(".");
          const key = parts.pop()!;
          const parent = parts.reduce((obj, part) => obj[part], calibration);
          if (value === null) delete parent[key];
          else parent[key] = value;
        }
        function near(actual: number|null, expected: number|null, tolerance: number) {
          if (actual === null || expected === null) expect(actual).toBe(expected);
          else expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
        }
        for (const preset of fixture.presets.sites) {
          const wordPreset = preset === "strict" ? "strict" : preset === "balanced" ? "general" : "beginner";
          const result = evaluateFeedback(heads, calibration as Calibration, vector.context, vector.input, preset, wordPreset, vector.opt_in)!;
          expect(result.path).toEqual(vector.path);
          expect(result.pathWord).toEqual(vector.path_word);
          expect(result.spans).toEqual(vector.spans);
          expect(result.sites).toHaveLength(vector.sites.length);
          for (const [i,site] of result.sites.entries()) {
            const ref = vector.sites[i];
            expect([site.i,site.window,site.word]).toEqual([ref.i,ref.window,ref.word]);
            expect(Object.keys(site.best).sort()).toEqual(Object.keys(ref.classes).sort());
            for (const [cls, edit] of Object.entries(site.best)) {
              const expected = ref.classes[cls];
              expect(edited(site.window,edit.index-site.i,edit)).toEqual(expected.alternative);
              near(edit.llrA,expected.llr_log_probs,fixture.tolerance.llr);
              near(edit.llrB,expected.llr_inter1,fixture.tolerance.llr);
              near(edit.fused,expected.fused,fixture.tolerance.llr);
            }
            expect({classes:site.flagged,site_class:site.winner}).toEqual(ref.flagged[preset]);
          }
          expect(result.words).toHaveLength((vector.words ?? []).length);
          for (const [i,word] of result.words.entries()) {
            const expected = vector.words[i];
            expect(word.word).toBe(expected.word);
            expect(word.best?.cls ?? null).toBe(expected.class);
            near(word.best?.fused ?? null,expected.fused,fixture.tolerance.llr);
            expect(word.flagged).toBe(expected.flagged[wordPreset]);
          }
          near(result.median,vector.madd.short_vowel_median_frames,fixture.tolerance.spans);
          expect(result.madd).toHaveLength(vector.madd.items.length);
          for (const [i,item] of result.madd.entries()) {
            const ref = vector.madd.items[i];
            expect([item.i,item.cls,item.scoring,item.aared]).toEqual([ref.i,ref.class,ref.scoring,ref.aared_at_stop]);
            near(item.ratio,ref.ratio,fixture.tolerance.ratio);
            if (preset in ref.count) expect(item.count).toBe(ref.count[preset]);
            if (preset in ref.flagged) expect(item.flagged).toBe(ref.flagged[preset]);
          }
          for (const [items,refs,field] of [
            [result.qalqalah, vector.qalqalah, "p_burst"],
            [result.gemination, vector.gemination, "p_held"],
          ] as const) {
            expect(items).toHaveLength(refs.length);
            items.forEach((item,i) => {
              expect(item.i).toBe(refs[i].i);
              near(item.value,refs[i][field],fixture.tolerance.probability);
              if (preset in refs[i].flagged) expect(item.flagged).toBe(refs[i].flagged[preset]);
            });
          }
          expect(result.sites.filter(x=>x.winner).map(x=>[x.i,x.winner])).toEqual(vector.must_flag[preset]);
        }
      });
    }
  });
}
